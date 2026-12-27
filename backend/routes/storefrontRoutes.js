import express from "express";
import { getStorefrontConfiguration } from "../controllers/storefrontController.js";

const router = express.Router();

router.get("/config", getStorefrontConfiguration);

export default router;
