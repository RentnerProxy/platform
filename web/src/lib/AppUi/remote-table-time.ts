/** Plain strings are allowed even in time columns, so a cell can have no sortable date. */
export function remoteTableDate(value: string): Date | undefined {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? undefined : date
}
