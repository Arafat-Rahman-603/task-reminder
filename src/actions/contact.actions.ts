"use server";

import { headers } from "next/headers";
import { z } from "zod";
import dbConnect from "@/lib/db";
import ContactMessage from "@/models/ContactMessage";
import { sendEmail } from "@/lib/email/resend";
import { escapeHtml, sanitizeEmailSubject } from "@/lib/security-utils";
import { checkCommRateLimit } from "@/lib/comm/rate-limit";

const contactFormSchema = z.object({
  name: z.string().trim().min(1, "Name is required.").max(120, "Name is too long."),
  email: z.string().trim().email("Please enter a valid email address.").max(254),
  phone: z.string().trim().max(40, "Phone number is too long.").optional().or(z.literal("")),
  subject: z.string().trim().max(200, "Subject is too long.").optional().or(z.literal("")),
  message: z.string().trim().min(5, "Message must be at least 5 characters.").max(5000, "Message is too long."),
});

export async function submitContactForm(
  prevState: Record<string, unknown> | null | undefined,
  formData: FormData
) {
  try {
    const raw = {
      name: typeof formData.get("name") === "string" ? (formData.get("name") as string) : "",
      email: typeof formData.get("email") === "string" ? (formData.get("email") as string) : "",
      phone: typeof formData.get("phone") === "string" ? (formData.get("phone") as string) : "",
      subject: typeof formData.get("subject") === "string" ? (formData.get("subject") as string) : "",
      message: typeof formData.get("message") === "string" ? (formData.get("message") as string) : "",
    };

    const parsed = contactFormSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues[0]?.message || "Please fill out all required fields validly.",
      };
    }

    const { name, email, phone, subject, message } = parsed.data;

    let clientIp = "unknown";
    try {
      const hdrs = await headers();
      const fwd = hdrs.get("x-forwarded-for") || hdrs.get("x-real-ip") || "";
      clientIp = fwd.split(",")[0]?.trim() || "unknown";
    } catch {
      clientIp = "unknown";
    }

    const ipRate = await checkCommRateLimit(`contact:ip:${clientIp}`, 5, 10 * 60 * 1000);
    if (!ipRate.allowed) {
      return {
        success: false,
        error: "Too many contact requests. Please wait a few minutes and try again.",
      };
    }

    const emailRate = await checkCommRateLimit(
      `contact:email:${email.toLowerCase()}`,
      5,
      10 * 60 * 1000
    );
    if (!emailRate.allowed) {
      return {
        success: false,
        error: "Too many contact requests for this email. Please try again later.",
      };
    }

    await dbConnect();

    const finalSubject = subject || "Inquiry from Manageo Contact Form";

    // Persist contact inquiry in Database for Admin Panel viewing
    await ContactMessage.create({
      name,
      email: email.toLowerCase(),
      phone: phone || undefined,
      subject: finalSubject,
      message,
      status: "unread",
    });

    const receiverEmail =
      process.env.CONTACT_RECEIVER_EMAIL ||
      process.env.RESEND_SENDER_EMAIL ||
      "axiomixs@gmail.com";

    const safeName = escapeHtml(name);
    const safeEmail = escapeHtml(email);
    const safePhone = escapeHtml(phone || "N/A");
    const safeSubject = escapeHtml(subject || "N/A");
    const safeMessage = escapeHtml(message).replace(/\n/g, "<br>");

    const htmlContent = `
      <div style="font-family: sans-serif; padding: 20px; color: #1e293b;">
        <h2 style="color: #0284c7;">New Contact Message on Manageo</h2>
        <p><strong>Name:</strong> ${safeName}</p>
        <p><strong>Email:</strong> ${safeEmail}</p>
        <p><strong>Phone:</strong> ${safePhone}</p>
        <p><strong>Subject:</strong> ${safeSubject}</p>
        <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 16px 0;" />
        <p><strong>Message:</strong></p>
        <p style="background: #f8fafc; padding: 12px; border-radius: 8px;">${safeMessage}</p>
        <p style="font-size: 12px; color: #64748b; margin-top: 20px;">This message has also been saved to your Manageo Admin Panel.</p>
      </div>
    `;

    if (receiverEmail) {
      await sendEmail({
        to: receiverEmail,
        subject: sanitizeEmailSubject(`Contact Form: ${subject || "New Message from " + name}`),
        htmlContent,
      }).catch((err) => {
        console.error("Failed to forward contact email:", err);
      });
    }

    return {
      success: true,
      message: "Your message has been received! Our team will get back to you shortly.",
    };
  } catch (error) {
    console.error("Contact Form Error:", error);
    return { success: false, error: "An unexpected error occurred." };
  }
}
