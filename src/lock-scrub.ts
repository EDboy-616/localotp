export const MASKED_CODE_TEXT = '••• •••'

export function scrubCodeCells(cells: ArrayLike<{ textContent: string | null }>): void {
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]
    if (cell && cell.textContent !== MASKED_CODE_TEXT) cell.textContent = MASKED_CODE_TEXT
  }
}

export function codeCellTextScrubbed(text: string | null): boolean {
  return text === null || !/[0-9]/.test(text)
}
