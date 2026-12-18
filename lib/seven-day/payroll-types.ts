export type PayrollPickerPeriod = { id: string; label: string }
export type PayrollPickerBatch = { id: string; label: string; periods: PayrollPickerPeriod[] }
/** What the export action hands the browser: the Excel file is built there (exportRowsToXlsx). Plain strings and numbers only. */
export type PayrollExportFile = { filename: string; sheetName: string; headers: string[]; rows: (string | number)[][] }
