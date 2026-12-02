import { readFileSync } from 'node:fs'
import { writeFile, mkdir } from 'node:fs/promises'
import * as path from 'node:path'
import type { PaperConfig, LabelTemplate, LabelPreset } from './drivers/interface'

export type PrinterRole = 'fiscal' | 'label' | 'receipt'

export interface PrinterConnection {
  ip: string
  port: number
  timeout: number
  deviceName?: string
  /** axon-fpid: cartella di ascolto del Server di Stampa di axonFPiD_Pro_v7. */
  spoolDir?: string
  /** axon-fpid: cartella "LOG e file di risposta" di axonFPiD. Default: spoolDir. */
  logDir?: string
}

export interface PrinterConfig {
  id: string
  label: string
  role: PrinterRole
  driver: string
  connection: PrinterConnection
  operatorId: string
  deptMapping: Record<string, number>
  paper?: PaperConfig
  template?: LabelTemplate
  /**
   * Etichette: manda le copie una alla volta (un invio per copia, con pausa)
   * invece dell'invio unico. Serve alle teste che in sequenza perdono la
   * posizione dell'etichetta (Toshiba B-FV4T in emulazione ZPL): la seconda
   * esce troncata e la stampante si blocca. Più lento, quindi opt-in.
   */
  copiesOneByOne?: boolean
}

export interface AppConfig {
  printers: PrinterConfig[]
  autostart: boolean
  port: number
  logLevel: 'error' | 'warn' | 'info' | 'debug'
  /**
   * Layout etichetta riusabili, salvati dall'utente o importati da file.
   * Vivono qui e non nella stampante perché il senso è riapplicarli altrove:
   * stessa etichetta su più stampanti, o esportati per un altro cliente.
   */
  labelPresets?: LabelPreset[]
}

const DEFAULTS: AppConfig = {
  printers: [
    {
      id: 'fiscal',
      label: 'Stampante fiscale',
      role: 'fiscal',
      driver: 'epson-fpmate',
      connection: { ip: '192.168.1.10', port: 80, timeout: 10000 },
      operatorId: '1',
      deptMapping: { '22.00': 1, '10.00': 2, '5.00': 3, '4.00': 4, '0.00': 5 },
    },
  ],
  autostart: true,
  port: 8765,
  logLevel: 'info',
  labelPresets: [],
}

function migrate(raw: Record<string, unknown>): AppConfig {
  // Old format: has top-level `driver` key but no `printers`
  if ('driver' in raw && !('printers' in raw)) {
    const connection = (raw['connection'] as PrinterConnection) ?? {
      ip: '192.168.1.10',
      port: 80,
      timeout: 10000,
    }
    const printer: PrinterConfig = {
      id: 'fiscal',
      label: 'Stampante fiscale',
      role: 'fiscal',
      driver: (raw['driver'] as string) ?? 'epson-fpmate',
      connection,
      operatorId: (raw['operatorId'] as string) ?? '1',
      deptMapping: (raw['deptMapping'] as Record<string, number>) ?? {},
    }
    return {
      ...DEFAULTS,
      autostart: raw['autostart'] !== undefined ? (raw['autostart'] as boolean) : DEFAULTS.autostart,
      port: raw['port'] !== undefined ? (raw['port'] as number) : DEFAULTS.port,
      logLevel:
        raw['logLevel'] !== undefined
          ? (raw['logLevel'] as AppConfig['logLevel'])
          : DEFAULTS.logLevel,
      printers: [printer],
    }
  }
  const VALID_ROLES: PrinterRole[] = ['fiscal', 'label', 'receipt']
  const merged = { ...DEFAULTS, ...raw } as AppConfig
  if (!Array.isArray(merged.printers) || merged.printers.length === 0) {
    merged.printers = DEFAULTS.printers.map((p) => ({ ...p }))
  }
  merged.printers = merged.printers.map((p) => ({
    ...p,
    role: VALID_ROLES.includes(p.role) ? p.role : ('fiscal' as PrinterRole),
  }))
  // I preset arrivano anche da file importati: scarta quanto non ha la forma attesa
  // invece di far esplodere l'editor più tardi.
  merged.labelPresets = sanitizePresets(merged.labelPresets)
  return merged
}

/** Tiene solo i preset con id/nome/carta plausibili; il resto viene scartato. */
export function sanitizePresets(raw: unknown): LabelPreset[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((p): p is LabelPreset => {
    if (!p || typeof p !== 'object') return false
    const c = p as Partial<LabelPreset>
    return (
      typeof c.id === 'string' &&
      c.id.length > 0 &&
      typeof c.name === 'string' &&
      c.name.length > 0 &&
      !!c.paper &&
      Number.isFinite(Number(c.paper.widthMm)) &&
      !!c.template &&
      typeof c.template === 'object'
    )
  })
}

export interface ConfigManager {
  get(): AppConfig
  save(partial: Partial<AppConfig>): Promise<void>
}

export function createConfigManager(filePath: string): ConfigManager {
  let current = loadSync(filePath)

  function loadSync(fp: string): AppConfig {
    try {
      const raw = JSON.parse(readFileSync(fp, 'utf-8')) as Record<string, unknown>
      return migrate(raw)
    } catch {
      return { ...DEFAULTS }
    }
  }

  return {
    get(): AppConfig {
      return current
    },
    async save(partial: Partial<AppConfig>): Promise<void> {
      current = { ...current, ...partial }
      await mkdir(path.dirname(filePath), { recursive: true })
      await writeFile(filePath, JSON.stringify(current, null, 2), 'utf-8')
    },
  }
}
