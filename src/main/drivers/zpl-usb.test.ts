import { describe, it, expect, vi } from 'vitest'
import { ZplUsbDriver } from './zpl-usb'
import { DEFAULT_LABEL_PAPER, DEFAULT_LABEL_TEMPLATE } from '../printing/defaults'
import type { DriverConfig, LabelData } from './interface'

const cfg: DriverConfig = {
  ip: '', port: 0, timeout: 3000, operatorId: '1', deptMapping: {}, deviceName: 'ZDesigner GK420d',
}
const layout = { paper: DEFAULT_LABEL_PAPER, template: DEFAULT_LABEL_TEMPLATE }
const label: LabelData = { name: 'Maglietta', price: 19.9, barcode: '8001234567890' }

function makeDriver(printers = ['ZDesigner GK420d']) {
  const calls: Array<{ device: string; data: string }> = []
  const send = vi.fn(async (device: string, data: Buffer) => {
    calls.push({ device, data: data.toString('utf-8') })
  })
  const driver = new ZplUsbDriver({ send, listPrinters: async () => printers })
  return { driver, send, calls }
}

describe('ZplUsbDriver', () => {
  it('invia ZPL raw alla coda di sistema configurata, con barcode nativo', async () => {
    const { driver, calls } = makeDriver()
    await driver.connect(cfg)
    const res = await driver.printLabel(label, layout)
    expect(res.success).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].device).toBe('ZDesigner GK420d')
    expect(calls[0].data).toMatch(/^\^XA/)
    expect(calls[0].data).toMatch(/\^B[EC]/)
    expect(calls[0].data).not.toContain('^PQ')
  })

  it('le copie sono un solo job con il formato ripetuto, senza ^PQ', async () => {
    const { driver, send, calls } = makeDriver()
    await driver.connect(cfg)
    const res = await driver.printLabelCopies(label, layout, 5)
    expect(res.success).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    expect(calls[0].data).not.toContain('^PQ')
    expect(calls[0].data.match(/\^XA/g)).toHaveLength(5)
  })

  it('batch: più formati in un solo job', async () => {
    const { driver, send, calls } = makeDriver()
    await driver.connect(cfg)
    const res = await driver.printLabelBatch([{ label, layout }, { label, layout }])
    expect(res.success).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    expect(calls[0].data.match(/\^XA/g)).toHaveLength(2)
  })

  it('senza deviceName fallisce senza inviare', async () => {
    const { driver, send } = makeDriver()
    await driver.connect({ ...cfg, deviceName: undefined })
    const res = await driver.printLabel(label, layout)
    expect(res.success).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('errore dello spooler → success false con messaggio', async () => {
    const driver = new ZplUsbDriver({
      send: async () => { throw new Error('OpenPrinter failed') },
      listPrinters: async () => [],
    })
    await driver.connect(cfg)
    const res = await driver.printLabel(label, layout)
    expect(res).toMatchObject({ success: false, errorMessage: 'OpenPrinter failed' })
  })

  it('status: online se la coda esiste (case-insensitive)', async () => {
    const { driver } = makeDriver(['zdesigner gk420d'])
    await driver.connect(cfg)
    expect((await driver.getStatus()).online).toBe(true)
    const { driver: d2 } = makeDriver(['Altra'])
    await d2.connect(cfg)
    expect((await d2.getStatus()).online).toBe(false)
  })
})
