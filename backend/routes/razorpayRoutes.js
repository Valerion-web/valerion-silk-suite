import express from 'express'
import { protectCustomer } from '../middleware/authMiddleware.js'
import { requireConcreteStore } from '../middleware/storeMiddleware.js'
import {
  createLegacyRazorpayOrder,
  createRazorpayOrder,
  verifyRazorpayPayment,
} from '../controllers/razorpayController.js'
import { getRazorpayPaymentStatus } from '../controllers/razorpayPaymentStatusController.js'

const router = express.Router()
router.use(protectCustomer, requireConcreteStore)
router.post('/order', createLegacyRazorpayOrder)
router.post('/verify', verifyRazorpayPayment)
router.post('/v2/order', createRazorpayOrder)
router.post('/v2/verify', verifyRazorpayPayment)
router.post('/v2/status', getRazorpayPaymentStatus)

export default router