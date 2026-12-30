import { stripVTControlCharacters } from 'node:util'
import { pathToFileURL } from 'node:url'

// Playwright attaches the request headers to timeouts, including the owner cookie.
export function redactTestOutput(value) {
  return stripVTControlCharacters(String(value))
    .replace(/((?:set-cookie|cookie|authorization|proxy-authorization):)[^\r\n]*/gi, '$1 [redacted]')
    .replace(/(token=)[^\s"'<>]+/gi, '$1[redacted]')
    .replace(/dsh-auth-[^=\s]+=[^;\s]+/gi, '[redacted]')
    .replace(/file:\/\/\/[^\s"'<>]*?\/node_modules\/@deepseek-ai\//gu,'<host>/node_modules/@deepseek-ai/')
    .replaceAll(pathToFileURL(process.cwd()).href+'/', '<repo>/')
    .replaceAll(process.cwd()+'/', '<repo>/')
}
