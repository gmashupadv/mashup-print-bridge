// src/main/drivers/zpl-network.ts
// Driver ZPL raw TCP (porta tipica 9100) per etichettatrici che emulano Zebra:
// Printex G300, Godex, TSC, Zebra. Genera ZPL nativo (testo + barcode ^BE/^BC),
// niente raster: stampa nitida e nessun rendering offscreen.
import { createConnection } from 'node:net'
import type {
  PrinterDriver, DriverConfig, PrinterStatus, PrintResult,
  LabelData, LabelLayout, LabelJob, Capability,
} from './interface'
import { buildLabelZpl, repeatLabelZpl } from '../printing/zpl'
import { sendTcp } from './escpos-network'

export interface ZplDeps {
  send(host: string, port: number, timeout: number, data: Buffer): Promise<void>
}

const OK: PrintResult = { success: true, receiptNumber: '', closureNumber: '', printerSerial: '', errorMessage: '' }

function fail(err: unknown): PrintResult {
  return {
    success: false,
    receiptNumber: '',
    closureNumber: '',
    printerSerial: '',
    errorMessage: err instanceof Error ? err.message : 'Unknown error',
  }
}

export class ZplNetworkDriver implements PrinterDriver {
  readonly name = 'zpl-network'
  readonly capabilities: Capability[] = ['label']
  private cfg: DriverConfig | null = null
  private deps: ZplDeps

  constructor(deps?: Partial<ZplDeps>) {
    this.deps = { send: deps?.send ?? sendTcp }
  }

  async connect(config: DriverConfig): Promise<void> {
    this.cfg = config
  }

  async disconnect(): Promise<void> {
    this.cfg = null
  }

  private requireCfg(): DriverConfig {
    if (!this.cfg) throw new Error('zpl-network: not connected')
    return this.cfg
  }

  async getStatus(): Promise<PrinterStatus> {
    if (!this.cfg)
      return { online: false, paperPresent: false, coverClosed: false, errorMessage: 'Not connected' }
    return new Promise((resolve) => {
      const cfg = this.cfg!
      const socket = createConnection({ host: cfg.ip, port: cfg.port })
      const timer = setTimeout(() => {
        socket.destroy()
        resolve({ online: false, paperPresent: false, coverClosed: false, errorMessage: 'Timeout' })
      }, Math.min(cfg.timeout, 3000))
      socket.on('connect', () => {
        clearTimeout(timer)
        socket.destroy()
        resolve({ online: true, paperPresent: true, coverClosed: true, errorMessage: '' })
      })
      socket.on('error', (err) => {
        clearTimeout(timer)
        resolve({ online: false, paperPresent: false, coverClosed: false, errorMessage: err.message })
      })
    })
  }

  async printLabel(label: LabelData, layout: LabelLayout): Promise<PrintResult> {
    return this.printLabelCopies(label, layout, 1)
  }

  /**
   * Copie: N formati ^XA…^XZ in un solo invio, una sola connessione alla 9100
   * (vedi repeatLabelZpl: niente ^PQ, che le emulazioni Toshiba gestiscono male).
   * Il timeout va scalato sulla quantità — la testa accetta i byte subito ma
   * chiude la connessione solo dopo aver sfornato le etichette.
   */
  async printLabelCopies(label: LabelData, layout: LabelLayout, copies: number): Promise<PrintResult> {
    const cfg = this.requireCfg()
    try {
      const qty = Math.max(1, Math.trunc(Number(copies) || 1))
      const zpl = repeatLabelZpl(label, layout, qty)
      await this.deps.send(cfg.ip, cfg.port, cfg.timeout * qty, Buffer.from(zpl, 'utf-8'))
      return { ...OK }
    } catch (err: unknown) {
      return fail(err)
    }
  }

  /**
   * Etichette diverse fra loro (es. "Copia cliente" / "Copia negozio") in un solo
   * invio: più formati ^XA…^XZ uno dopo l'altro sulla stessa connessione.
   */
  async printLabelBatch(jobs: LabelJob[]): Promise<PrintResult> {
    const cfg = this.requireCfg()
    try {
      const zpl = jobs.map(({ label, layout }) => buildLabelZpl(label, layout)).join('')
      await this.deps.send(cfg.ip, cfg.port, cfg.timeout * Math.max(1, jobs.length), Buffer.from(zpl, 'utf-8'))
      return { ...OK }
    } catch (err: unknown) {
      return fail(err)
    }
  }
}
