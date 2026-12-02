import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from 'fastify'
import type {
  PrinterDriver,
  Capability,
  NonFiscalLine,
  LabelData,
  PrintResult,
  ReceiptItem,
  ReceiptPayment,
} from './drivers/interface'
import type { PrinterConfig } from './config'
import { DEFAULT_LABEL_PAPER, DEFAULT_LABEL_TEMPLATE } from './printing/defaults'
import { assertPrintableBarcode } from './printing/barcode'
import { buildCourtesyDoc, type CourtesyData } from './printing/courtesy-receipt'
import {
  buildDepositDoc,
  buildDepositLabelLayout,
  parseDepositRequest,
} from './printing/deposit-receipt'

export interface ManagedPrinter {
  config: PrinterConfig
  driver: PrinterDriver
}

export interface ServerOptions {
  getPrinters: () => ManagedPrinter[]
  version: string
  /** Pausa fra una copia e l'altra con `copiesOneByOne` (test: 0). */
  copyPauseMs?: number
}

/** Tempo lasciato alla testa per finire l'etichetta e riallinearsi prima della successiva. */
const DEFAULT_COPY_PAUSE_MS = 1500

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function capabilityError(printer: ManagedPrinter, cap: Capability): string {
  return `La stampante '${printer.config.id}' non supporta l'operazione '${cap}'`
}

// CORS + Private Network Access. Il POS gira su origin pubblico HTTPS
// (es. https://cashflow.mashupadv.it) e chiama il bridge in loopback: il browser
// pretende sia gli header CORS sia, per la PNA, Access-Control-Allow-Private-Network.
// Nessun cookie/credenziale in gioco → riflettiamo l'origin (con Vary) senza allowlist.
function applyCorsHeaders(req: FastifyRequest, reply: FastifyReply): void {
  const origin = req.headers.origin
  reply.header('Access-Control-Allow-Origin', origin ?? '*')
  reply.header('Vary', 'Origin')
  reply.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  reply.header('Access-Control-Allow-Headers', 'Content-Type')
  if (req.headers['access-control-request-private-network']) {
    reply.header('Access-Control-Allow-Private-Network', 'true')
  }
}

export function resolveByCapability(
  printers: ManagedPrinter[],
  cap: Capability,
  id?: string
): { printer: ManagedPrinter } | { status: number; error: string } {
  if (id) {
    const p = printers.find((x) => x.config.id === id)
    if (!p) return { status: 404, error: `Printer not found: ${id}` }
    if (!p.driver.capabilities.includes(cap)) return { status: 409, error: capabilityError(p, cap) }
    return { printer: p }
  }
  const p = printers.find((x) => x.driver.capabilities.includes(cap))
  if (!p) return { status: 503, error: `Nessuna stampante con capability '${cap}' configurata` }
  return { printer: p }
}

// Caratteri di controllo (0-31, 127): non stampabili in nessuna simbologia.
function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 32 || c === 127) return true
  }
  return false
}

export function buildServer(opts: ServerOptions): FastifyInstance {
  const app = Fastify({ logger: false })
  const { getPrinters, version } = opts
  const copyPauseMs = opts.copyPauseMs ?? DEFAULT_COPY_PAUSE_MS

  // Header CORS/PNA su ogni risposta delle route reali (GET/POST).
  app.addHook('onRequest', async (req, reply) => {
    applyCorsHeaders(req, reply)
  })

  // Preflight: le POST con Content-Type application/json sono "non-simple" → OPTIONS.
  // Route wildcard esplicita così la preflight matcha sempre (niente 404) e chiude a 204.
  app.options('/*', async (req, reply) => {
    applyCorsHeaders(req, reply)
    reply.code(204).send()
  })

  app.get('/ping', async () => {
    const printers = getPrinters()
    return {
      ok: true,
      version,
      driver: printers[0]?.driver.name ?? '',
      printers: printers.map((p) => ({ id: p.config.id, driver: p.driver.name })),
    }
  })

  app.get('/status', async (_req, reply) => {
    // /status is the health-check used by legacy POS clients that expect THE fiscal printer.
    // Fallback to printers[0] keeps the endpoint useful in non-fiscal installations.
    const printers = getPrinters()
    const printer = printers.find((p) => p.driver.capabilities.includes('fiscal-receipt')) ?? printers[0] ?? null
    if (!printer) {
      reply.status(503)
      return { error: 'No printers configured' }
    }
    try {
      return await printer.driver.getStatus()
    } catch (err: unknown) {
      reply.status(500)
      return { error: err instanceof Error ? err.message : 'Unknown error' }
    }
  })

  app.get('/printers', async () => {
    const printers = getPrinters()
    const results = await Promise.allSettled(
      printers.map((p) => p.driver.getStatus())
    )
    return printers.map((p, i) => {
      const settled = results[i]
      return {
        id: p.config.id,
        label: p.config.label,
        role: p.config.role,
        capabilities: p.driver.capabilities,
        driver: p.driver.name,
        ip: p.config.connection.ip,
        status: settled.status === 'fulfilled' ? settled.value : { online: false, errorMessage: settled.reason?.message ?? 'Error' },
      }
    })
  })

  // Incoming items may omit `department` (resolved via deptMapping or defaulted to 1 below)
  type IncomingReceiptItem = Omit<ReceiptItem, 'department'> & { department?: number }

  app.post<{
    Body: { items: IncomingReceiptItem[]; discount: number; payments: ReceiptPayment[]; printerId?: string }
  }>(
    '/print',
    async (req, reply) => {
      const resolved = resolveByCapability(getPrinters(), 'fiscal-receipt', req.body.printerId)
      if ('error' in resolved) {
        reply.status(resolved.status)
        return { success: false, error: resolved.error }
      }
      const printer = resolved.printer
      try {
        const mapping = printer.config.deptMapping
        const items = req.body.items.map((item) => ({
          ...item,
          department: mapping[Number(item.vatRate).toFixed(2)] ?? item.department ?? 1,
        }))
        return await printer.driver.printReceipt!({
          items,
          discount: req.body.discount,
          payments: req.body.payments,
        })
      } catch (err: unknown) {
        reply.status(500)
        return { success: false, error: err instanceof Error ? err.message : 'Unknown error' }
      }
    }
  )

  app.post<{ Body: { lines: NonFiscalLine[]; cut?: boolean; printerId?: string } }>(
    '/print-nonfiscal',
    async (req, reply) => {
      const resolved = resolveByCapability(getPrinters(), 'non-fiscal', req.body.printerId)
      if ('error' in resolved) {
        reply.status(resolved.status)
        return { success: false, error: resolved.error }
      }
      try {
        return await resolved.printer.driver.printNonFiscal!({
          lines: req.body.lines ?? [],
          cut: req.body.cut ?? false,
        })
      } catch (err: unknown) {
        reply.status(500)
        return { success: false, error: err instanceof Error ? err.message : 'Unknown error' }
      }
    }
  )

  app.post<{ Body: CourtesyData & { printerId?: string } }>(
    '/print-courtesy',
    async (req, reply) => {
      const isStrArray = (v: unknown): v is string[] =>
        Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')
      if (!isStrArray(req.body.header)) {
        reply.status(400)
        return { success: false, error: 'header (array di stringhe non vuoto) è obbligatorio' }
      }
      if (!isStrArray(req.body.items)) {
        reply.status(400)
        return { success: false, error: 'items (array di stringhe non vuoto) è obbligatorio' }
      }
      const isStrArrayOrEmpty = (v: unknown): v is string[] =>
        Array.isArray(v) && v.every((x) => typeof x === 'string')
      if (req.body.number !== undefined && typeof req.body.number !== 'string') {
        reply.status(400)
        return { success: false, error: 'number deve essere una stringa' }
      }
      if (req.body.date !== undefined && typeof req.body.date !== 'string') {
        reply.status(400)
        return { success: false, error: 'date deve essere una stringa' }
      }
      if (req.body.returnPolicy !== undefined && !isStrArrayOrEmpty(req.body.returnPolicy)) {
        reply.status(400)
        return { success: false, error: 'returnPolicy deve essere un array di stringhe' }
      }
      if (req.body.footer !== undefined && !isStrArrayOrEmpty(req.body.footer)) {
        reply.status(400)
        return { success: false, error: 'footer deve essere un array di stringhe' }
      }
      const resolved = resolveByCapability(getPrinters(), 'non-fiscal', req.body.printerId)
      if ('error' in resolved) {
        reply.status(resolved.status)
        return { success: false, error: resolved.error }
      }
      try {
        return await resolved.printer.driver.printNonFiscal!(buildCourtesyDoc(req.body))
      } catch (err: unknown) {
        reply.status(500)
        return { success: false, error: err instanceof Error ? err.message : 'Unknown error' }
      }
    }
  )

  app.post<{ Body: { label: LabelData; copies?: number; printerId?: string } }>(
    '/print-label',
    async (req, reply) => {
      const { label } = req.body
      if (!label || typeof label.name !== 'string' || !Number.isFinite(label.price)) {
        reply.status(400)
        return { success: false, error: 'label.name (string) e label.price (number) sono obbligatori' }
      }

      if (label.barcode !== undefined && String(label.barcode).trim() !== '') {
        // Permissivo: EAN-13 solo se 13 cifre con checksum valido, altrimenti Code128 letterale.
        // Vuoto/spazi = nessun barcode (come il renderer). 400 solo se contiene
        // caratteri non stampabili in nessuna simbologia.
        try {
          assertPrintableBarcode(String(label.barcode))
        } catch (err: unknown) {
          reply.status(400)
          return { success: false, error: err instanceof Error ? err.message : 'Barcode non valido' }
        }
      }

      // Lotto (contenuto del QR): stringa stampabile, al massimo 200 caratteri. Vuoto = nessun QR.
      // Il limite sta sotto la capacità del QR di versione 10 (213 byte) per lasciare margine.
      if (label.lot !== undefined && label.lot !== null) {
        const lot: unknown = label.lot
        if (typeof lot !== 'string' || lot.length > 200 || hasControlChars(lot)) {
          reply.status(400)
          return {
            success: false,
            error: 'label.lot deve essere una stringa di al massimo 200 caratteri, senza caratteri di controllo',
          }
        }
      }

      // Validate copies: if provided must be a finite number >= 1
      const rawCopies = req.body.copies
      if (rawCopies !== undefined && rawCopies !== null) {
        if (!Number.isFinite(rawCopies) || Math.trunc(rawCopies as number) < 1) {
          reply.status(400)
          return { success: false, error: 'copies deve essere un numero ≥ 1' }
        }
      }
      const copies = Math.min(50, Math.trunc((rawCopies as number) ?? 1))

      const resolved = resolveByCapability(getPrinters(), 'label', req.body.printerId)
      if ('error' in resolved) {
        reply.status(resolved.status)
        return { success: false, error: resolved.error }
      }
      const pc = resolved.printer.config
      const layout = {
        paper: { ...DEFAULT_LABEL_PAPER, ...pc.paper },
        template: { ...DEFAULT_LABEL_TEMPLATE, ...pc.template },
      }
      const driver = resolved.printer.driver
      let copiesPrinted = 0
      try {
        // Copie in un invio solo dove il driver lo sa fare: ripetere la connessione
        // per ogni copia sulla 9100 fa perdere etichette alle teste lente. Con
        // copiesOneByOne (Toshiba) si fa il contrario: una copia per invio, con pausa.
        if (driver.printLabelCopies && !pc.copiesOneByOne) {
          const res = await driver.printLabelCopies(label, layout, copies)
          return {
            ...res,
            copiesRequested: rawCopies ?? 1,
            copiesPrinted: res.success ? copies : 0,
          }
        }
        let last: PrintResult | null = null
        for (let i = 0; i < copies; i++) {
          if (i > 0 && pc.copiesOneByOne) await sleep(copyPauseMs)
          last = await driver.printLabel!(label, layout)
          if (!last.success) break
          copiesPrinted++
        }
        return { ...last, copiesRequested: rawCopies ?? 1, copiesPrinted }
      } catch (err: unknown) {
        reply.status(500)
        return { success: false, error: err instanceof Error ? err.message : 'Unknown error', copiesPrinted }
      }
    }
  )

  // Ricevuta di acconto: una stampa per voce di copyLabels, sulla stampante
  // scontrini (non-fiscal) o etichette (label). I numeri arrivano già calcolati
  // dal gestionale e qui si formattano soltanto. Contratto in CLAUDE.md.
  app.post('/print-deposit', async (req, reply) => {
    const parsed = parseDepositRequest(req.body)
    if (!parsed.ok) {
      reply.status(400)
      return { success: false, error: parsed.error }
    }
    const { format, printerId, copyLabels, data } = parsed.request
    const resolved = resolveByCapability(getPrinters(), format === 'receipt' ? 'non-fiscal' : 'label', printerId)
    if ('error' in resolved) {
      reply.status(resolved.status)
      return { success: false, error: resolved.error }
    }
    const { driver, config: pc } = resolved.printer
    const copiesRequested = copyLabels.length
    let copiesPrinted = 0
    try {
      let res: PrintResult | null = null
      if (format === 'receipt') {
        const docs = copyLabels.map((copy) => buildDepositDoc(data, copy))
        // Un invio solo dove il driver lo sa fare (9100): niente connessioni a raffica.
        if (driver.printNonFiscalBatch) {
          res = await driver.printNonFiscalBatch(docs)
          copiesPrinted = res.success ? docs.length : 0
        } else {
          for (const doc of docs) {
            res = await driver.printNonFiscal!(doc)
            if (!res.success) break
            copiesPrinted++
          }
        }
      } else {
        const paper = { ...DEFAULT_LABEL_PAPER, ...pc.paper }
        // Il layout è tutto statico: label serve solo a dare un valore al barcode
        // anche nel caso limite in cui il numero d'ordine contenga "{value}".
        const label: LabelData = { name: data.orderNumber, price: data.remaining, barcode: data.barcode || undefined }
        const jobs = copyLabels.map((copy) => ({ label, layout: buildDepositLabelLayout(data, copy, paper) }))
        if (driver.printLabelBatch && !pc.copiesOneByOne) {
          res = await driver.printLabelBatch(jobs)
          copiesPrinted = res.success ? jobs.length : 0
        } else {
          for (const [i, job] of jobs.entries()) {
            if (i > 0 && pc.copiesOneByOne) await sleep(copyPauseMs)
            res = await driver.printLabel!(job.label, job.layout)
            if (!res.success) break
            copiesPrinted++
          }
        }
      }
      if (!res || !res.success) {
        reply.status(500)
        return {
          ...res,
          success: false,
          error: res?.errorMessage || 'Stampa non riuscita',
          copiesRequested,
          copiesPrinted,
        }
      }
      return { ...res, copiesRequested, copiesPrinted }
    } catch (err: unknown) {
      reply.status(500)
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Unknown error',
        copiesRequested,
        copiesPrinted,
      }
    }
  })

  app.post<{ Body: { operatorId?: string; printerId?: string } }>('/daily-close', async (req, reply) => {
    const resolved = resolveByCapability(getPrinters(), 'daily-close', req.body.printerId)
    if ('error' in resolved) {
      reply.status(resolved.status)
      return { success: false, error: resolved.error }
    }
    const printer = resolved.printer
    try {
      const operatorId = req.body.operatorId ?? printer.config.operatorId ?? '1'
      return await printer.driver.dailyClose!(operatorId)
    } catch (err: unknown) {
      reply.status(500)
      return { success: false, error: err instanceof Error ? err.message : 'Unknown error' }
    }
  })

  app.post<{ Body: { operatorId?: string; printerId?: string } }>('/open-drawer', async (req, reply) => {
    const resolved = resolveByCapability(getPrinters(), 'drawer', req.body.printerId)
    if ('error' in resolved) {
      reply.status(resolved.status)
      return { success: false, error: resolved.error }
    }
    const printer = resolved.printer
    try {
      await printer.driver.openDrawer!(req.body.operatorId ?? printer.config.operatorId ?? '1')
      reply.status(204)
      return
    } catch (err: unknown) {
      reply.status(500)
      return { success: false, error: err instanceof Error ? err.message : 'Unknown error' }
    }
  })

  return app
}

export async function startServer(
  opts: ServerOptions & { port: number }
): Promise<FastifyInstance> {
  const app = buildServer(opts)
  await app.listen({ host: '127.0.0.1', port: opts.port })
  return app
}
