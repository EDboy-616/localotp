export type ModalLockGate = {

  enter(): void

  exit(): void

  isOpen(): boolean

  shouldLockOnBlur(): boolean

  suppressedCount(): number
}

export function createModalLockGate(): ModalLockGate {
  let depth = 0
  let suppressed = 0
  return {
    enter(): void {
      depth += 1
    },
    exit(): void {

      depth = depth > 0 ? depth - 1 : 0
    },
    isOpen(): boolean {
      return depth > 0
    },
    shouldLockOnBlur(): boolean {
      if (depth > 0) {
        suppressed += 1
        return false
      }
      return true
    },
    suppressedCount(): number {
      return suppressed
    },
  }
}
