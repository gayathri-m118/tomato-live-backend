import { ErrorRequestHandler } from "express";
export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err?.name === "ZodError") return res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Invalid request", details: err.issues } });
  console.error(err);
  res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Unexpected server error" } });
};