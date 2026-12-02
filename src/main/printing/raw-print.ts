// src/main/printing/raw-print.ts
// Invio di byte RAW a una coda di stampa del sistema operativo, bypassando il driver
// grafico: serve alle etichettatrici USB che parlano un linguaggio nativo (ZPL).
// - Windows: winspool (OpenPrinter/StartDocPrinter con datatype "RAW"/WritePrinter)
//   chiamato da PowerShell con Add-Type: nessun modulo nativo da compilare.
// - macOS/Linux: `lp -d <coda> -o raw <file>` (CUPS).
import { execFile } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Nome stampante e percorso file passano per variabili d'ambiente, mai nel testo
// dello script: nessuna iniezione possibile dal nome coda.
const WIN_RAW_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class MpbRawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO {
    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
  }
  [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool OpenPrinter(string name, out IntPtr h, IntPtr defaults);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool ClosePrinter(IntPtr h);
  [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern int StartDocPrinter(IntPtr h, int level, [In] DOCINFO di);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndDocPrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool StartPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool WritePrinter(IntPtr h, byte[] buf, int count, out int written);
  static Exception Err(string what) { return new Win32Exception(Marshal.GetLastWin32Error(), what); }
  public static void Send(string printer, byte[] data) {
    IntPtr h;
    if (!OpenPrinter(printer, out h, IntPtr.Zero)) throw Err("OpenPrinter '" + printer + "'");
    try {
      DOCINFO di = new DOCINFO();
      di.pDocName = "Mashup Print Bridge";
      di.pDataType = "RAW";
      if (StartDocPrinter(h, 1, di) == 0) throw Err("StartDocPrinter");
      try {
        if (!StartPagePrinter(h)) throw Err("StartPagePrinter");
        int written;
        if (!WritePrinter(h, data, data.Length, out written)) throw Err("WritePrinter");
        if (written != data.Length) throw new Exception("WritePrinter: scritti " + written + " di " + data.Length + " byte");
        EndPagePrinter(h);
      } finally { EndDocPrinter(h); }
    } finally { ClosePrinter(h); }
  }
}
"@
[MpbRawPrinter]::Send($env:MPB_PRINTER, [System.IO.File]::ReadAllBytes($env:MPB_FILE))
`

function run(cmd: string, args: string[], timeout: number, env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, windowsHide: true, env: { ...process.env, ...env } }, (err, _stdout, stderr) => {
      if (!err) return resolve()
      const detail = String(stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(0, 3).join(' ')
      if ((err as NodeJS.ErrnoException & { killed?: boolean }).killed)
        return reject(new Error(`Stampa RAW: timeout dopo ${timeout}ms`))
      reject(new Error(`Stampa RAW fallita: ${detail || err.message}`))
    })
  })
}

/** Invia `data` così com'è alla coda `deviceName`. Risolve quando il job è nello spooler. */
export async function sendRawToPrinter(deviceName: string, data: Buffer, timeout: number): Promise<void> {
  if (!deviceName) throw new Error('Stampante di sistema non selezionata')
  const dir = await mkdtemp(join(tmpdir(), 'mpb-raw-'))
  const file = join(dir, 'job.prn')
  try {
    await writeFile(file, data)
    // PowerShell + compilazione Add-Type richiedono 1-3 s al primo avvio: minimo 15 s
    const t = Math.max(timeout, 15_000)
    if (process.platform === 'win32') {
      const encoded = Buffer.from(WIN_RAW_SCRIPT, 'utf16le').toString('base64')
      await run(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        t,
        { MPB_PRINTER: deviceName, MPB_FILE: file }
      )
    } else {
      await run('lp', ['-d', deviceName, '-o', 'raw', file], t)
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
