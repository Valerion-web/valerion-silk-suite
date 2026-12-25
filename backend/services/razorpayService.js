import crypto from 'node:crypto'
import Razorpay from 'razorpay'

const PAYMENT_CURRENCY = 'INR'
const RAZORPAY_PAYMENT_PAGE_SIZE = 100
const RAZORPAY_PAYMENT_MAX_PAGES = 100

const getWebhookSecret = () => process.env.RAZORPAY_WEBHOOK_SECRET?.trim() || null

const getRazorpayConfig = () => ({
  keyId: process.env.RAZORPAY_KEY_ID?.trim() || null,
  keySecret: process.env.RAZORPAY_KEY_SECRET?.trim() || null,
})

export const verifyRazorpaySignature = ({ orderId, paymentId, signature }) => {
  const { keySecret } = getRazorpayConfig()
  if (!keySecret || !orderId || !paymentId || !signature) return false
  const expected = crypto.createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex')
  const provided = Buffer.from(String(signature))
  if (provided.length !== expected.length) return false
  return crypto.timingSafeEqual(Buffer.from(expected), provided)
}

export const createRazorpayOrder = async ({ amountInPaise, receipt, currency = PAYMENT_CURRENCY } = {}) => {
  const { keyId, keySecret } = getRazorpayConfig()
  if (!keyId || !keySecret) {
    throw Object.assign(new Error('Razorpay server configuration is unavailable'), { code: 'RAZORPAY_CONFIG_MISSING' })
  }

  if (!Number.isSafeInteger(amountInPaise) || amountInPaise < 1 || typeof receipt !== 'string' || !receipt || typeof currency !== 'string' || !currency) {
    throw Object.assign(new Error('Invalid Razorpay order parameters'), { code: 'RAZORPAY_INVALID_PARAMETERS' })
  }

  const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret })
  return razorpay.orders.create({ amount: amountInPaise, currency, receipt })
}

export const findRazorpayOrderByReceipt = async ({ receipt, amount, currency = PAYMENT_CURRENCY } = {}) => {
  const { keyId, keySecret } = getRazorpayConfig()
  if (!keyId || !keySecret) {
    throw Object.assign(new Error('Razorpay server configuration is unavailable'), { code: 'RAZORPAY_CONFIG_MISSING' })
  }
  if (typeof receipt !== 'string' || !receipt || receipt.length > 40 || !Number.isSafeInteger(amount) || typeof currency !== 'string' || !currency) {
    throw Object.assign(new Error('Invalid Razorpay receipt lookup parameters'), { code: 'RAZORPAY_INVALID_PARAMETERS' })
  }

  const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret })
  const collection = await razorpay.orders.all({ receipt, count: 100 })
  const matches = (Array.isArray(collection?.items) ? collection.items : []).filter((order) => order?.receipt === receipt)
  if (matches.length === 0) return null
  if (matches.length !== 1) throw Object.assign(new Error('Multiple Razorpay Orders matched this receipt'), { code: 'RAZORPAY_RECEIPT_AMBIGUOUS' })

  const order = matches[0]
  if (Number(order.amount) !== amount || order.currency !== currency) {
    throw Object.assign(new Error('Razorpay Order does not match this Payment attempt'), { code: 'RAZORPAY_RECEIPT_MISMATCH' })
  }
  return order
}

export const fetchRazorpayOrderPayments = async ({ orderId } = {}) => {
  const { keyId, keySecret } = getRazorpayConfig()
  if (!keyId || !keySecret) {
    throw Object.assign(new Error('Razorpay server configuration is unavailable'), { code: 'RAZORPAY_CONFIG_MISSING' })
  }
  if (typeof orderId !== 'string' || !/^order_[A-Za-z0-9_-]{1,128}$/.test(orderId)) {
    throw Object.assign(new Error('Invalid Razorpay Order identifier'), { code: 'RAZORPAY_INVALID_PARAMETERS' })
  }

  const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret })
  const payments = []
  const seenPaymentIds = new Set()
  let skip = 0
  for (let page = 0; page < RAZORPAY_PAYMENT_MAX_PAGES; page += 1) {
    const collection = await razorpay.api.get({
      url: `/orders/${orderId}/payments`,
      data: { count: RAZORPAY_PAYMENT_PAGE_SIZE, skip },
    })
    if (!Number.isSafeInteger(collection?.count)
      || collection.count < 0
      || collection.count > RAZORPAY_PAYMENT_PAGE_SIZE
      || !Array.isArray(collection.items)
      || collection.count !== collection.items.length) {
      throw Object.assign(new Error('Razorpay payment lookup returned an incomplete result'), { code: 'RAZORPAY_PAYMENT_LOOKUP_INCOMPLETE' })
    }

    for (const payment of collection.items) {
      if (typeof payment?.id !== 'string'
        || !/^pay_[A-Za-z0-9_-]{1,128}$/.test(payment.id)
        || seenPaymentIds.has(payment.id)
        || payment.order_id !== orderId
        || !Number.isSafeInteger(payment.amount)
        || payment.amount < 1
        || typeof payment.currency !== 'string'
        || !/^[A-Z]{3}$/.test(payment.currency)
        || !['created', 'authorized', 'captured', 'refunded', 'failed', 'cancelled'].includes(payment.status)) {
        throw Object.assign(new Error('Razorpay payment lookup returned an unknown or inconsistent result'), { code: 'RAZORPAY_PAYMENT_LOOKUP_UNKNOWN' })
      }
      seenPaymentIds.add(payment.id)
      payments.push({
        id: payment.id,
        orderId: payment.order_id,
        amount: payment.amount,
        currency: payment.currency,
        status: payment.status,
      })
    }

    if (collection.items.length < RAZORPAY_PAYMENT_PAGE_SIZE) return payments
    skip += collection.items.length
  }

  throw Object.assign(new Error('Razorpay payment lookup exceeded the safe pagination limit'), { code: 'RAZORPAY_PAYMENT_LOOKUP_INCOMPLETE' })
}

export const verifyRazorpayWebhookSignature = ({ rawBody, signature } = {}) => {
  const webhookSecret = getWebhookSecret()
  if (!webhookSecret || !Buffer.isBuffer(rawBody) || !signature || typeof signature !== 'string') return false

  const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex')
  const provided = Buffer.from(signature.trim(), 'utf8')
  if (provided.length !== expected.length) return false
  return crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), provided)
}