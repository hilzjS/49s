import { Router, type IRouter } from "express";
import healthRouter from "./health";
import scrapeRouter from "./scrape";
import dataRouter from "./data";
import predictionsRouter from "./predictions";
import superhybridRouter from "./superhybrid";
import { billingRouter } from "./billing";

const router: IRouter = Router();

router.use(healthRouter);
router.use(scrapeRouter);
router.use("/data", dataRouter);
router.use("/predictions", predictionsRouter);
router.use("/superhybrid", superhybridRouter);
router.use("/billing", billingRouter);

export default router;
