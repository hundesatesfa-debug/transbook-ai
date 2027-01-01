import { handleTranslate } from "../lib/handler.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Use POST." });
    return;
  }
  const { status, json } = await handleTranslate(req.body ?? {}, req.headers ?? {});
  res.status(status).json(json);
}
