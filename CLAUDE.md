# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this project is

**Mashup Print Bridge** is a lightweight Electron desktop app that runs as a background tray process on a POS machine. It exposes a local HTTP server on `localhost:8765` (bound to `127.0.0.1` only) that receives print requests from the Mashup POS browser frontend and translates them into the native protocol of one or more connected fiscal printers.

Docs and UI strings are in Italian; code identifiers are in English.

## Commands

```bash
npm install            # install dependencies
npm run dev            # electron-vite dev (hot reload main + renderer)
npm run build          # electron-vite build → out/
npm run lint           # eslint, --max-warnings 0 (must be clean)
npm test               # vitest run (one-shot)
npm run test:watch     # vitest watch mode
npm run dist:win       # build + electron-builder --win (NSIS .exe)
npm run dist:mac       # build + electron-builder --mac (.dmg)
npm run dist:linux     # build + electron-builder --linux (.AppImage/.deb)
```

Run a single test file or pattern:
```bash
npx vitest run src/main/config.test.ts
npx vitest run -t "migrates old config"
```

Build is **electron-vite** (config in `electron.vite.config.ts`), not raw `tsc`. There are three tsconfigs: `tsconfig.node.json` (main/preload), `tsconfig.web.json` (renderer), and the root `tsconfig.json` referencing them.

Config file at runtime: `app.getPath('userData')/config.json`.

## Architecture

Three Electron layers, each compiled by electron-vite into `out/`:

- **`src/main/`** — Node.js main process. Entry `index.ts` owns app lifecycle: tray menu, the config window, the Fastify server, the updater, and a `Map<printerId, PrinterDriver>` of live driver instances. It wires config → drivers → server.
  - **`printing/`** — shared rendering/encoding helpers used by drivers:
    - `deposit-receipt.ts` — ricevuta di acconto (`/print-deposit`): validazione della richiesta, documento non fiscale per copia, layout etichetta a elementi statici
    - `defaults.ts` — default label paper (50×30 mm), default template, sample label for previews, `BUILTIN_LABEL_PRESETS` (layout pronti: standard 50×30, solo prezzo 30×12 per matite/trucchi, prezzo+prezzo pieno 40×20, verticale 12×40 ruotata)
    - `label-template.ts` — **modello di layout condiviso** fra i motori di stampa: `LabelElement[]` posizionati in mm assoluti, `resolvePaper`/`resolveElements` (coercizione numerica + guardia anti-iniezione), `defaultElementsFor` (layout automatico ricalcolato sulla carta), `elementText`/`barcodeValue` (formattazione dei valori), `fitFontMm`/`linesNeeded` (adattamento del corpo al riquadro, condiviso HTML+ZPL), `materializeTemplate` (auto → elementi modificabili), `scaleLayout` (riscala un layout esplicito per le teste che non coprono tutta la carta)
    - `qr.ts` — QR code per il **lotto** (elemento `qr`): `qrPlan` sceglie modalità (numerica/alfanumerica/byte UTF-8) e versione 1-10 a correzione M, `qrFit` calcola ingrandimento e posizione del simbolo in dot (lato minore del riquadro, 4 moduli di quiet zone per lato, centrato), `qrMatrix`/`qrSvg` lo disegnano per l'anteprima con `qrcode-generator`. **ZPL e anteprima usano la stessa `qrFit` a 8 dot/mm**, quindi il simbolo ha la stessa misura a video e su carta. Oltre la versione 10 lancia un errore (nessuna stampa muta)
    - `barcode.ts` — pure-SVG barcode rendering with auto-detection (`barcodeSvg`): 13 numeric digits with valid checksum → EAN-13, anything else (alphanumeric SKUs, **12 digits / UPC-A**, bad checksum) → Code128 literal. The printed barcode always encodes the exact string the POS sent: a check digit is never added, otherwise the scanned value would not match the stored one; `assertPrintableBarcode` is the permissive server-side validator; `hri: false` toglie le cifre sotto le barre e `barcodeModuleCount(value)` dà il numero di moduli (serve a ricavare la larghezza del modulo da una larghezza voluta)
    - `label-renderer.ts` — `LabelData + LabelLayout` → self-contained HTML (also non-fiscal docs → HTML); ogni elemento è un `position:absolute` in mm, la rotazione usa `translate(...) rotate(...)` ancorata a (x, y)
    - `escpos-encoder.ts` — ESC/POS byte encoding: CP858 text, formatted non-fiscal lines, raster bitmaps
    - `html-to-bitmap.ts` — renders HTML to a monochrome bitmap via an offscreen BrowserWindow (for ESC/POS raster)
    - `silent-print.ts` — silent printing of HTML through the OS driver (hidden BrowserWindow, **no print dialog**) + `listSystemPrinters()`
    - `paper-info.ts` — per-OS probing of paper sizes for a system printer (`lpoptions` on macOS/Linux, PowerShell on Windows)
- **`src/preload/index.ts`** — exposes a typed `window.bridge` API to the renderer over `contextBridge` (`getConfig`, `saveConfig`, `testDriver(printerId?, kind?)` with test prints, `listDrivers`, `listSystemPrinters`, `getPaperInfo`, `previewLabel`, plus `onLogEvent`/`onUpdateAvailable` subscriptions).
- **`src/renderer/`** — React + Tailwind config UI (single window). Talks to main **only via `window.bridge` IPC**, never via the HTTP server.

### Two separate interfaces — don't confuse them

1. **HTTP server (`server.ts`, port 8765)** — consumed by the external POS browser. Print/status operations only.
2. **IPC (`preload` ↔ `ipcMain` handlers in `index.ts`)** — consumed by the local React config UI. Config read/write and driver testing.

Config is **not** exposed over HTTP. There are no `GET/PUT /config` HTTP routes; config goes through IPC (`config:get` / `config:save`).

## Driver layer

Drivers live in `src/main/drivers/` and implement `PrinterDriver` (`interface.ts`):

```typescript
interface PrinterDriver {
  readonly name: string
  readonly capabilities: Capability[]   // 'fiscal-receipt' | 'non-fiscal' | 'label' | 'daily-close' | 'drawer' | 'cut'
  connect(config: DriverConfig): Promise<void>
  disconnect(): Promise<void>
  getStatus(): Promise<PrinterStatus>
  // Optional methods: present only when the matching capability is declared
  printReceipt?(data: ReceiptData): Promise<PrintResult>
  printNonFiscal?(doc: NonFiscalDoc): Promise<PrintResult>
  printLabel?(label: LabelData, layout: LabelLayout): Promise<PrintResult>
  printLabelCopies?(label, layout, copies): Promise<PrintResult>   // copie native, vedi sotto
  dailyClose?(operatorId: string): Promise<PrintResult>
  openDrawer?(operatorId: string): Promise<void>
}
```

A driver's `capabilities` array is the contract: the server routes requests only to printers whose driver declares the needed capability, and the optional methods (`printReceipt`/`printNonFiscal`/`printLabel`/`dailyClose`/`openDrawer`) must be implemented iff the matching capability is declared.

`printNonFiscalBatch(docs)` e `printLabelBatch(jobs)` sono opzionali come `printLabelCopies`: più documenti (o etichette diverse fra loro) in un solo invio. Li implementano `escpos-network` e `zpl-network` per non riaprire la 9100 a ogni copia; `/print-deposit` li preferisce al ciclo.

`printLabelCopies` è l'eccezione: non è legata a una capability ma alla **capacità della testa di ripetere l'etichetta da sé**. Quando c'è, `/print-label` la chiama una volta con la quantità invece di ciclare N volte su `printLabel`. Serve perché sulla porta 9100 riaprire la connessione a ogni copia fa perdere etichette (vedi `sendTcp` sotto).

`registry.ts` is the single source of truth for available drivers — a name→factory map. **To add a driver: implement the interface, then register it in `registry.ts`.** `listDrivers()` (surfaced to the UI via IPC) and `createDriver(name)` both read from this map.

Registered drivers:
- `epson-fpmate` — HTTP POST XML to Epson RT printers; fiscal + non-fiscal (`fiscal-receipt`, `non-fiscal`, `daily-close`, `drawer`)
- `ditron-wec` — raw TCP for Ditron; **stub** (throws "not implemented — pending Wireshark capture")
- `ditron-streamwec` — HTTP/1.0 POST `/cmd/wec` (port 80) with plain-text WEC commands; fiscal + non-fiscal. Receipt syntax confirmed from a capture of the Danea gestionale: `CLEAR` / `CHIAVE REG` / `VEND REP=,PREZZO=,DES='…'` / `SUBT` / `CHIUS T=<tender>` / `wecfine`; success response is one `OK.` line per command. `DES=` gives the descriptive ("parlante") receipt — **preferred over `ditron-keycode` because it prints the article name**. Tender codes are printer-programmed (this unit: cash=1, card=5)
- `ditron-keycode` — HTTPS POST `/cmd/keycode` emulating the physical keypad (same protocol as Ditron's own FCR Manager web UI); status via GET `/cmd/display` (`fiscal-receipt`, `daily-close`, `drawer`)
- `escpos-network` — raw TCP port 9100 ESC/POS, complete: non-fiscal + label (rendered HTML → raster bitmap) + cut (`non-fiscal`, `label`, `cut`)
- `zpl-network` — raw TCP port 9100 ZPL for Zebra-emulation label printers (Printex G300, Godex, TSC, Zebra); native barcodes (`^BE` EAN-13, `^BC` Code128) e QR (`^BQ`) generated by `printing/zpl.ts`, no raster (`label`). Le **copie** sono un solo invio su una sola connessione: `printLabelCopies` ripete il formato `^XA…^XZ` N volte (`repeatLabelZpl`), col timeout scalato sulla quantità. **Niente `^PQ`**: sull'emulazione ZPL delle Toshiba TEC la prima etichetta usciva e poi la stampante si bloccava. `buildLabelZpl` legge lo **stesso modello a elementi** dell'anteprima HTML: mm → dot con `^FO x,y`, testo con `^A0<orient>` + `^FB` (a capo e allineamento), rotazione `N/R/I/B`, linee `^GB`, barcode con `^BY` ricavato dalla larghezza del riquadro
- `zpl-usb` — stesso ZPL di `zpl-network` ma per etichettatrici **USB** installate nel sistema (es. Zebra GK420d): invia i byte in **RAW** alla coda `connection.deviceName` bypassando il driver grafico (`printing/raw-print.ts`: su Windows winspool `StartDocPrinter` datatype `RAW` via PowerShell `Add-Type`, nome coda e file passati per variabili d'ambiente; su macOS/Linux `lp -o raw`). Copie (formato ripetuto) e batch in un solo job (`label`)
- `os-printer` — prints via the OS printer driver (`connection.deviceName`), silent, no dialog; label + non-fiscal (`label`, `non-fiscal`)
- `axon-fpid` — stampanti fiscali RT pilotate da **axonFPiD_Pro_v7** (A.P.esse): il driver non parla con la stampante ma deposita file di comandi **SF20** nella cartella di ascolto del Server di Stampa e legge `Response_<job>.xml` dalla cartella LOG (`fiscal-receipt`, `non-fiscal`, `daily-close`, `drawer`). Scrittura `.tmp` + rename atomico, coda seriale, timeout diagnostico a tre esiti. La sintassi SF20 non è documentata da nessuna fonte: quella di **vendita** è stata ricavata dagli "Scontrini di test" del Pannello del Tecnico e validata su una RT30 FW serie 2 G100 emettendo uno scontrino reale (`3/S/desc//qty/prezzo/reparto/iva///0/` → `U/` → `4/importo/Sconto//0/0/1/` → `5/cod/importo////PC//`; importo pagamento 0 = salda il residuo, e lo sconto è di riga o sul totale a seconda che stia prima o dopo `U/`). Il **documento gestionale** (non fiscale, usato da `/print-courtesy`) è `7/1/1/<testo>/` per riga più `m/` per chiudere, sintassi catturata dal LOG verbose di axonFPiD mentre Danea stampava uno scontrino di cortesia; testo troncato a 32 caratteri, attributi `bold`/`size`/`align` ignorati. Restano ignoti **chiusura giornaliera**, **apertura cassetto** e la **natura di esenzione** per l'IVA 0%: `printing/sf20.ts` li isola dietro `Sf20CommandUnavailableError` — vedi `docs/axon-fpid-setup.md`, che documenta anche la procedura di cattura via LOG verbose. La sonda (`driver:probe`) legge tabella IVA e reparti dalla RT per generare `deptMapping`; supporta i 12 slot IVA del FW serie 2 G100, non solo le 5 lettere A-E della serie 1.

`DriverConfig` is a flattened per-printer shape (`ip`, `port`, `timeout`, `operatorId`, `deptMapping`, plus optional `deviceName`, `paper`, `template`) built in `index.ts:driverConfigFrom()` from a `PrinterConfig`.

## Multi-printer model

Config holds a `printers[]` array; each printer has an `id` and a `role` (`fiscal` | `label` | `receipt`). The server resolves the target printer per request via `resolveByCapability` in `server.ts`:

- explicit `printerId` in the body → that printer, or **404** if the id doesn't exist, **409** if it exists but lacks the needed capability;
- `printerId` omitted → the **first printer whose driver declares the capability**, or **503** if none does.

`GET /status` is the exception (legacy health check): it targets the first **fiscal** printer (`fiscal-receipt` capability), falling back to `printers[0]`. `index.ts:buildManagedPrinters()` joins config entries with their live driver instances and hands the list to the server via `getPrinters()`.

## REST API (localhost:8765)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/ping` | Health check: version + active driver + printer list |
| GET | `/status` | Status of the first fiscal printer (fallback `printers[0]`) |
| GET | `/printers` | All configured printers with `role`, `capabilities` and live status (settled in parallel) |
| POST | `/print` | Print fiscal receipt; body `{ items, discount, payments, printerId? }` |
| POST | `/print-nonfiscal` | Non-fiscal document; body `{ lines: [{ text, bold?, size?, align? }], cut?, printerId? }` |
| POST | `/print-courtesy` | Scontrino di cortesia (non fiscale); body `{ header[], items[], number?, date?, returnPolicy?[], footer?[], printerId? }` |
| POST | `/print-label` | Product label; body `{ label: { name, price, variant?, sku?, barcode?, lot? }, copies?, printerId? }` |
| POST | `/print-deposit` | Ricevuta di acconto su scontrino o etichetta; body `{ format, copyLabels[], orderNumber, customerName, customerPhone, depositDate, total, paid, remaining, header?, barcode?, depositMethod?, giftCardAmount?, printerId? }` |
| POST | `/daily-close` | Z closure; body `{ operatorId?, printerId? }` |
| POST | `/open-drawer` | Cash drawer open; body `{ operatorId?, printerId? }`; 204 on success |

Printer resolution for every print route follows the capability rule above (explicit `printerId` → 404/409; omitted → first printer with the capability → 503 if none).

`/print` remaps each item's `department` via the target printer's `deptMapping` keyed by `vatRate.toFixed(2)`.

`/print-label`: `label.name` (string) and `label.price` (number) are mandatory → **400** otherwise. `copies` is clamped to 1–50; the response includes `copiesRequested` (il valore **chiesto**, non clampato) e `copiesPrinted` (partial failures return `success: false` with the copies actually printed; con le copie native è 0 o tutte, la testa non riporta i parziali). Sui driver di rete `copiesPrinted` conta gli **invii riusciti**, non le etichette uscite: la 9100 non dà riscontro. The label layout merges the printer's `paper`/`template` config over `DEFAULT_LABEL_PAPER`/`DEFAULT_LABEL_TEMPLATE`.

## Layout etichetta (modello a elementi)

Un `LabelTemplate` **senza** `elements` significa *layout automatico*: nome → variante → prezzo/SKU → barcode ancorato in basso, ricalcolato da `defaultElementsFor()` in base al formato carta. È il comportamento storico e resta il default.

Un template **con** `elements` è un layout esplicito: una lista di riquadri in millimetri assoluti sulla carta.

```ts
interface LabelElement {
  id: string
  type: 'name'|'variant'|'price'|'compareAtPrice'|'sku'|'barcode'|'qr'|'static'|'line'
  visible?: boolean          // false = nascosto ma conservato
  xMm: number; yMm: number; wMm: number; hMm?: number
  fontMm?: number; bold?: boolean; align?: 'left'|'center'|'right'
  maxLines?: number          // a capo del testo
  autoFit?: boolean          // riduce fontMm finché il testo entra nel riquadro (default false)
  minFontMm?: number         // pavimento dell'autoFit (default 1.8); sotto, il testo resta tagliato
  rotate?: 0|90|180|270      // ancorata a (x, y), estende verso destra/basso
  text?: string              // 'static': il testo; altri tipi: formato con {value}; 'barcode': codice fisso; 'qr': contenuto fisso o formato con {value} = lotto
  showHri?: boolean          // barcode: cifre sotto le barre
  moduleMm?: number          // barcode: larghezza barre forzata (default: ricavata da wMm)
  strikethrough?: boolean    // default true su compareAtPrice
}
```

Regole trasversali ai due motori (HTML e ZPL):
- se il campo prodotto è assente, l'elemento **sparisce** invece di lasciare un buco (`elementText` → `null`);
- per il barcode `hMm` è l'altezza dell'**intero blocco** (barre + cifre) e `wMm` determina la larghezza del modulo — ridimensionare il riquadro allarga/stringe le barre;
- il **QR del lotto** (`type: 'qr'`) è quadrato: conta `min(wMm, hMm)`, l'ingrandimento è a numeri interi di dot (1-10 per modulo, `^BQ` nativo con correzione M su ZPL, `rotate` ignorato perché un QR si legge in ogni orientamento) e lascia sempre la quiet zone, quindi il simbolo può risultare più piccolo del riquadro. Il contenuto è `label.lot`, un valore fisso in `text`, oppure un formato `LOT:{value}`; senza lotto l'elemento sparisce. `/print-label` risponde **400** se `lot` non è una stringa, supera 200 caratteri o contiene caratteri di controllo. Il layout automatico non include mai il QR: si aggiunge dall'editor;
- `fontScale` resta un moltiplicatore globale dei corpi; `showBarcode: false` (campo legacy v1) resta un interruttore globale del barcode;
- `autoFit` è opt-in per elemento: `fitFontMm()` (in `label-template.ts`) stima la larghezza del testo da una tabella di avanzamenti in em, simula l'a capo greedy e scala `fontMm` a passi di 0.05mm finché il testo entra in `wMm × maxLines × hMm`, fermandosi a `minFontMm`. Il calcolo sta nel modello **condiviso** e non nel browser perché la Zebra non sa misurare il testo: un fit lato HTML farebbe divergere anteprima e stampa ZPL;
- ogni valore passa da `resolveElements()`, che coercizza i numeri: nessun `NaN` e nessuna iniezione di CSS/ZPL da input IPC.

I preset (`AppConfig.labelPresets`) sono layout riusabili salvati dall'utente, esportabili/importabili in JSON via IPC (`label:export-preset` / `label:import-preset`); `BUILTIN_LABEL_PRESETS` sono quelli forniti con l'app (IPC `label:builtin-presets`). L'editor visuale è `renderer/components/LabelDesigner.tsx`: riquadri trascinabili e ridimensionabili sovrapposti all'anteprima HTML reale, più il pannello numerico; `LabelTemplatePanel.tsx` gestisce carta, libreria preset e il passaggio automatico ↔ personalizzato.

`/print-nonfiscal` line options: `bold` (boolean), `size` (`normal` | `double`), `align` (`left` | `center` | `right`); `cut` requests a paper cut where supported.

`/print-courtesy`: documento non fiscale strutturato. `header` e `items` (array di stringhe non vuoti) sono obbligatori → **400** altrimenti. Il layout (ordine blocchi, righe vuote, titolo "Scontrino di cortesia N") è prodotto da `printing/courtesy-receipt.ts`; l'invio passa per la capability `non-fiscal` (stessa regola 404/409/503). Lo split payment NON è qui: è già gestito da `/print` via l'array `payments`.

`/print-deposit`: ricevuta di acconto, una stampa per voce di `copyLabels` (1-5). Validazione e impaginazione in `printing/deposit-receipt.ts` (`parseDepositRequest`, `buildDepositDoc`, `buildDepositLabelLayout`); contratto completo in `docs/integrazione-gestionale.md` §4.9. Gli importi arrivano già calcolati dal gestionale: il bridge li formatta (`formatEur`, `€ 1.234,56`) e **non li ricalcola mai**. Se il driver risponde `success: false` la rotta dà **500**, non 200 come `/print-courtesy`.
- `format: 'receipt'` → capability `non-fiscal`: un `NonFiscalDoc` per copia con `cut: true`, su 32 colonne (`RECEIPT_COLS`, la riga più stretta: 58mm e axonFPiD). Il barcode è una riga con `NonFiscalLine.barcode`: lo disegnano `escpos-encoder` (GS k nativo) e `renderNonFiscalHtml` (SVG); tutti gli altri driver stampano il `text` della riga, cioè il numero d'ordine in doppia altezza. Epson FP-Mate **non** stampa ancora il barcode (`printBarCode` non è stato provato su una RT reale: un XML rifiutato farebbe perdere tutta la ricevuta).
- `format: 'label'` → capability `label`: nessun motore dedicato. Il layout è un `LabelTemplate` di elementi `static` + `barcode` calcolato sulla carta della stampante (il `template` configurato è ignorato), quindi HTML, ZPL e raster ESC/POS lo stampano già. Righe impilate con `autoFit`; sotto 2,2mm di corpo si tolgono righe facoltative per priorità (intestazione → metodo → barcode → gift card → data → titolo); nome, telefono, ordine, i tre importi e la copia restano sempre.
- Copie: se il driver ha `printNonFiscalBatch` / `printLabelBatch` (escpos-network, zpl-network) parte **un solo invio** sulla 9100, altrimenti un ciclo di `printNonFiscal` / `printLabel` che si ferma alla prima copia fallita (`copiesPrinted`).

## Config schema

```json
{
  "printers": [
    {
      "id": "fiscal",
      "label": "Stampante fiscale",
      "role": "fiscal",
      "driver": "epson-fpmate",
      "connection": { "ip": "192.168.1.10", "port": 80, "timeout": 10000 },
      "operatorId": "1",
      "deptMapping": { "22.00": 1, "10.00": 2, "5.00": 3, "4.00": 4, "0.00": 5 }
    },
    {
      "id": "labels",
      "label": "Etichettatrice",
      "role": "label",
      "driver": "os-printer",
      "connection": { "ip": "", "port": 0, "timeout": 10000, "deviceName": "Brother_QL_820NWB" },
      "operatorId": "1",
      "deptMapping": {},
      "paper": { "widthMm": 50, "heightMm": 30, "orientation": "portrait", "marginsMm": { "top": 1, "right": 2, "bottom": 1, "left": 2 } },
      "template": { "preset": "product-price", "showBarcode": true, "fontScale": 1 }
    }
  ],
  "autostart": true,
  "port": 8765,
  "logLevel": "info",
  "labelPresets": [
    {
      "id": "preset-abc",
      "name": "Etichetta matite",
      "paper": { "widthMm": 30, "heightMm": 12, "marginsMm": { "top": 1, "right": 1.5, "bottom": 1, "left": 1.5 } },
      "template": {
        "version": 2,
        "elements": [
          { "id": "price", "type": "price", "xMm": 1.5, "yMm": 2.4, "wMm": 27, "hMm": 7, "fontMm": 5.4, "bold": true, "align": "center" }
        ]
      }
    }
  ]
}
```

Per-printer fields: `copiesOneByOne` (etichette: una copia per invio con 1,5s di pausa, ignorando `printLabelCopies`/`printLabelBatch` — per la Toshiba B-FV4T, che in sequenza tronca la seconda etichetta e si blocca sia con `^PQ` sia con formati ripetuti), `role` (`fiscal` | `label` | `receipt`, used by the UI; routing uses driver capabilities), `connection.deviceName` (OS printer name, required by `os-printer`), `connection.spoolDir` / `connection.logDir` (cartella di ascolto e cartella LOG di axonFPiD, richieste da `axon-fpid`), optional `paper` and `template` (label layout overrides; defaults in `printing/defaults.ts`).

`labelPresets` è la libreria dei layout etichetta, condivisa fra tutte le stampanti; `config.ts:sanitizePresets()` scarta le voci malformate (anche quelle che arrivano da un file importato).

`deptMapping` maps VAT-rate strings to printer-specific fiscal department numbers. `config.ts:migrate()` upgrades the **legacy single-printer format** (top-level `driver`/`connection`/`operatorId`/`deptMapping`, no `printers`) into the array form — preserve that migration path when touching config.

## Stampa raw su TCP 9100 (`sendTcp`)

`sendTcp` in `drivers/escpos-network.ts` è condivisa da `escpos-network` e `zpl-network`. Due invarianti da non rompere — entrambe sono state causa di job scartati:

1. **Si legge sempre dal socket** (`socket.on('data', …)`, anche solo per scartare). Molte teste 9100 rispondono con byte di stato non richiesti; lasciarli nel buffer di ricezione fa sì che la chiusura emetta un **RST** invece del FIN, e un RST con dati ancora in volo fa scartare il job alla stampante.
2. **Non si chiude a forza subito dopo la scrittura.** Il callback di `end()` dice solo che i byte sono nel buffer del kernel. Si aspetta la chiusura del peer (`'close'`), con un linger di 400ms per le teste che tengono aperta la connessione e non chiudono mai, e il timeout resta armato per tutta l'attesa.

Corollario: **evitare i cicli di connessioni ravvicinate** sulla 9100 — le teste accettano una connessione per volta. Le copie si mandano tutte in un solo invio (per ZPL il formato ripetuto N volte, non `^PQ`: vedi Toshiba) invece di riconnettersi per ogni copia.

## Security constraint

The Fastify server **must** bind to `127.0.0.1` only — never `0.0.0.0` (see `startServer` in `server.ts`). No auth token is needed since it's loopback-only. Printer credentials stay in the local `config.json` and are never sent to cloud backends.

The POS frontend runs on a public HTTPS origin and calls the bridge in loopback, so the server sends **CORS + Private Network Access** headers (`applyCorsHeaders` in `server.ts`): origin is reflected (no credentials, so no allowlist), preflight `OPTIONS` is handled by a wildcard route returning 204, and `Access-Control-Allow-Private-Network: true` is granted when Chrome's PNA preflight asks for it.

## Distribution

`electron-builder` (config in `electron-builder.yml`). GitHub Releases is the auto-update server (`owner: gmashupadv`, `repo: mashup-print-bridge`) via `updater.ts`. Autostart uses `app.setLoginItemSettings()`.

## Integration with Mashup Cashflow (POS frontend)

The POS uses `PrintBridgeClient` (`src/shared/lib/printBridgeClient.ts` in the POS repo) which calls `isAvailable()` first; if the bridge is unreachable it falls back to the legacy `EpsonFiscalClient`. Keep the HTTP contract stable.

## Notes

- `*.pcapng` / `ditron.html` at the repo root are packet captures / protocol reverse-engineering scratch for the Ditron drivers — not part of the build.
- `axonfpid_pro_v7.txt` e `sf20.txt` sono i manuali A.P.esse / Micrelec usati per il driver `axon-fpid` — non fanno parte della build.
- Tests use vitest; coverage spans `config`, `server`, the drivers (`epson-fpmate`, `ditron-streamwec`, `ditron-keycode`, `escpos-network` — incluso `sendTcp` contro un server TCP finto in loopback —, `zpl-network`, `os-printer`) and the `printing/` helpers (`barcode`, `label-template`, `label-renderer`, `zpl`, `escpos-encoder`, `paper-info`).
