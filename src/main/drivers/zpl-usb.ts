// src/main/drivers/zpl-usb.ts
// ZPL nativo verso una stampante USB installata nel sistema (es. Zebra GK420d):
// stesso ZPL di zpl-network, ma inviato in RAW alla coda di stampa del SO invece
// che sulla porta 9100. Bypassa il driver grafico, quindi formato carta e retinatura
// del driver Zebra non contano: misura e barcode sono quelli dell'anteprima.
import type {
  PrinterDriver, DriverConfig, PrinterStatus, PrintResult,
  LabelData, LabelLayout, LabelJob, Capability,
} from './interface'
import { buildLabelZpl, repeatLabelZpl } from '../printing/zpl'

export interface ZplUsbDeps {
  send(deviceName: string, data: Buffer, timeout: number): Promise<void>
  listPrinters(): Promise<string[]>
}

async function defaultDeps(): Promise<ZplUsbDeps> {
  // Lazy import: listSystemPrinters richiede Electron a runtime
  const [raw, silent] = await Promise.all([import('../printing/raw-print'), import('../printing/silent-print')])
  return { send: raw.sendRawToPrinter, listPrinters: silent.listSystemPrinters }
}

const OK: PrintResult = { success: true, receiptNumber: '', closureNumber: '', printerSerial: '', errorMessage: '' }

function fail(err: unknown): PrintResult {
  return {
    success: false, receiptNumber: '', closureNumber: '', printerSerial: '',
    errorMessage: err instanceof Error ? err.message : String(err || 'Unknown error'),
  }
}

export class ZplUsbDriver implements PrinterDriver {
  readonly name = 'zpl-usb'
  readonly capabilities: Capability[] = ['label']
  private cfg: DriverConfig | null = null
  private depsOverride: ZplUsbDeps | null

  constructor(deps?: ZplUsbDeps) {
    this.depsOverride = deps ?? null
  }

  private async deps(): Promise<ZplUsbDeps> {
    return this.depsOverride ?? (await defaultDeps())
  }

  async connect(config: DriverConfig): Promise<void> {
    this.cfg = config
  }

  async disconnect(): Promise<void> {
    this.cfg = null
  }

  private device(): string {
    const d = this.cfg?.deviceName
    if (!d) throw new Error('zpl-usb: deviceName non configurato (seleziona la stampante di sistema)')
    return d
  }

  async getStatus(): Promise<PrinterStatus> {
    const device = this.cfg?.deviceName
    if (!device)
      return { online: false, paperPresent: false, coverClosed: false, errorMessage: 'Nessuna stampante di sistema selezionata' }
    try {
      const names = await (await this.deps()).listPrinters()
      const online = names.some((n) => n.toLowerCase() === device.toLowerCase())
      return {
        online, paperPresent: online, coverClosed: online,
        errorMessage: online ? '' : `Stampante di sistema non trovata: ${device}`,
      }
    } catch (err: unknown) {
      return { online: false, paperPresent: false, coverClosed: false,
        errorMessage: err instanceof Error ? err.message : 'Unknown error' }
    }
  }

  private timeout(units: number): number {
    return (this.cfg?.timeout || 10_000) * Math.max(1, units)
  }

  async printLabel(label: LabelData, layout: LabelLayout): Promise<PrintResult> {
    return this.printLabelCopies(label, layout, 1)
  }

  /** Copie: N formati ^XA…^XZ in un solo job nello spooler (vedi repeatLabelZpl). */
  async printLabelCopies(label: LabelData, layout: LabelLayout, copies: number): Promise<PrintResult> {
    try {
      const device = this.device()
      const qty = Math.max(1, Math.trunc(Number(copies) || 1))
      const zpl = repeatLabelZpl(label, layout, qty)
      await (await this.deps()).send(device, Buffer.from(zpl, 'utf-8'), this.timeout(1))
      return { ...OK }
    } catch (err: unknown) {
      return fail(err)
    }
  }

  /** Etichette diverse in un solo job: più formati ^XA…^XZ concatenati. */
  async printLabelBatch(jobs: LabelJob[]): Promise<PrintResult> {
    try {
      const device = this.device()
      const zpl = jobs.map(({ label, layout }) => buildLabelZpl(label, layout)).join('')
      await (await this.deps()).send(device, Buffer.from(zpl, 'utf-8'), this.timeout(1))
      return { ...OK }
    } catch (err: unknown) {
      return fail(err)
    }
  }
}
