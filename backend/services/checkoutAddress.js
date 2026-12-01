const normalizeCheckoutString = (value) => typeof value === 'string' ? value.trim() : ''

const checkoutError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode })

export const normalizeCheckoutAddress = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw checkoutError('A valid shipping address is required')
  }
  const name = normalizeCheckoutString(value.name)
  const line1 = normalizeCheckoutString(value.line1 ?? value.address)
  const line2 = normalizeCheckoutString(value.line2 ?? value.apartment)
  const city = normalizeCheckoutString(value.city)
  const state = normalizeCheckoutString(value.state)
  const postalCode = normalizeCheckoutString(value.postalCode ?? value.pincode)
  const country = normalizeCheckoutString(value.country)
  const phone = normalizeCheckoutString(value.phone ?? value.mobile)
  const email = normalizeCheckoutString(value.email)
  const phoneDigits = phone.replace(/\D/g, '')
  if (!name || name.length > 120 || !line1 || line1.length > 250
    || line2.length > 250 || !city || city.length > 100 || !state || state.length > 100
    || !/^[\p{L}\p{N} -]{4,12}$/u.test(postalCode) || !country || country.length > 80
    || phoneDigits.length < 10 || phoneDigits.length > 15
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw checkoutError('Enter valid shipping contact and address details')
  }
  return { name, line1, line2: line2 || null, city, state, postalCode, country, phone, email }
}
