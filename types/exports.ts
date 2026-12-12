export interface ExportColumn<T> {
  header: string
  accessor: (row: T) => string | number | null | undefined
}
