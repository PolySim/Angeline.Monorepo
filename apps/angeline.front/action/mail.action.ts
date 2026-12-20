"use server";

import { randomUUID } from "node:crypto";
import { z } from "zod";

const contact = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.email().max(254),
  message: z.string().trim().min(10).max(10000),
});

export async function sendMail(input: z.infer<typeof contact>) {
  const result = contact.safeParse(input);
  if (!result.success) return { success: false };

  const apiKey = process.env.NIGHTMAIL_API_KEY;
  const from = process.env.NIGHTMAIL_FROM;
  if (!apiKey || !from) {
    console.error("NightMail error: missing server configuration");
    return { success: false };
  }

  const { name, email, message } = result.data;
  try {
    const response = await fetch("https://nightmail.dev/v1/emails/send", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify({
        from,
        to: "angeline.desdevises@gmail.com",
        subject: "Nouvelle demande de contact depuis le site",
        text: `Nom : ${name}\nEmail : ${email}\n\nMessage :\n${message}`,
      }),
    });
    if (response.status !== 202) {
      console.error("NightMail error: HTTP", response.status);
      return { success: false };
    }
    console.info("NightMail: contact queued");
    return { success: true };
  } catch {
    console.error("NightMail error: delivery status unknown");
    return { success: false };
  }
}
