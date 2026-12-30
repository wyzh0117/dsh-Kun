// Reject common credential literals before they can be reused in another task.
// This complements the user's review. It cannot identify arbitrary private data.
export function containsCredential(text: string) {
  const value = text.normalize('NFKC')
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|xox[baprs]-)[A-Za-z0-9_-]{16,}|\bBearer\s+[A-Za-z\d._~+/-]{8,}|\b(?:https?|ssh|postgres(?:ql)?|mysql):\/\/[^\s/:@]+:[^\s/@]+@/iu.test(value)
    || /(?:\b(?:[\w-]+[_-])?(?:api[_-]?key|token|password|passwd|secret|authorization|private[_-]?key)|密钥|口令|密码)["']?\s*[:=]\s*["']?(?![$<{])[\w+./~=-]{4,}/iu.test(value)
}
