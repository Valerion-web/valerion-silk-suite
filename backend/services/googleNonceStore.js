import crypto from 'node:crypto'

export const GOOGLE_NONCE_TTL_MS = 5 * 60 * 1000

const hashNonce = (nonce, scope) => crypto.createHash('sha256').update(scope).update('\0').update(nonce).digest('hex')
const isValidScope = (scope) => typeof scope === 'string' && scope.length > 0

export const createGoogleNonceStore = ({ clock = Date.now, ttlMs = GOOGLE_NONCE_TTL_MS } = {}) => {
  const entries = new Map()

  const pruneExpired = (now) => {
    for (const [key, expiresAt] of entries) {
      if (expiresAt <= now) entries.delete(key)
    }
  }

  return {
    issue(nonce, scope = 'legacy') {
      if (typeof nonce !== 'string' || !nonce) throw new TypeError('A nonce is required')
      if (!isValidScope(scope)) throw new TypeError('A nonce scope is required')
      const now = clock()
      pruneExpired(now)
      entries.set(hashNonce(nonce, scope), now + ttlMs)
    },
    has(nonce, scope = 'legacy') {
      if (typeof nonce !== 'string' || !nonce || !isValidScope(scope)) return false
      const key = hashNonce(nonce, scope)
      const expiresAt = entries.get(key)
      if (expiresAt === undefined) return false
      if (expiresAt <= clock()) {
        entries.delete(key)
        return false
      }
      return true
    },
    consume(nonce, scope = 'legacy') {
      if (typeof nonce !== 'string' || !nonce || !isValidScope(scope)) return false
      const key = hashNonce(nonce, scope)
      const expiresAt = entries.get(key)
      if (expiresAt === undefined) return false
      entries.delete(key)
      return expiresAt > clock()
    },
  }
}

export const googleNonceStore = createGoogleNonceStore()