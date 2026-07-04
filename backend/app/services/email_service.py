import logging
from email.utils import formataddr
from html import escape
from typing import Any
from uuid import uuid4

import httpx

from app.core.config import get_settings

logger = logging.getLogger("vprep.email")


def _sender() -> str:
    settings = get_settings()
    return formataddr((settings.RESEND_FROM_NAME, settings.RESEND_FROM_EMAIL))


def _safe_name(display_name: str | None) -> str:
    cleaned = " ".join((display_name or "").split()).strip()
    return escape(cleaned or "there")


def _text_verification_email(code: str, display_name: str | None) -> str:
    greeting = " ".join((display_name or "").split()).strip() or "there"
    return "\n".join(
        [
            f"Hi {greeting},",
            "",
            f"Your V-Prep verification code is {code}.",
            "",
            "This code expires in 10 minutes.",
            "If you did not request it, you can safely ignore this email.",
            "",
            "V-Prep",
        ]
    )


def _html_verification_email(code: str, display_name: str | None) -> str:
    greeting = _safe_name(display_name)
    digits = "".join(
        f"""
        <td style="padding:0 4px;">
          <span style="display:inline-block;width:42px;height:50px;line-height:50px;border-radius:12px;background:#fff8f2;border:1px solid #e8d8e0;color:#1e1b17;font-size:24px;font-weight:800;text-align:center;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;">{escape(digit)}</span>
        </td>
        """
        for digit in code
    )

    return f"""<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="x-apple-disable-message-reformatting">
    <title>Your V-Prep verification code</title>
  </head>
  <body style="margin:0;padding:0;background:#fff8f2;color:#1e1b17;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">
      Your V-Prep verification code is {escape(code)}. It expires in 10 minutes.
    </div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#fff8f2;margin:0;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #e8d8e0;border-radius:20px;overflow:hidden;box-shadow:0 10px 30px rgba(96,22,75,0.10);">
            <tr>
              <td style="background:#60164b;padding:28px 30px;">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                  <tr>
                    <td>
                      <div style="font-size:20px;line-height:1;font-weight:800;color:#ffffff;letter-spacing:0;">V-Prep</div>
                      <div style="margin-top:8px;font-size:13px;color:#ffd8ec;">AI interview preparation</div>
                    </td>
                    <td align="right">
                      <div style="display:inline-block;border-radius:999px;background:#ffffff;color:#60164b;padding:8px 12px;font-size:12px;font-weight:800;">Secure sign in</div>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:34px 30px 10px;">
                <h1 style="margin:0;color:#1e1b17;font-size:26px;line-height:1.25;font-weight:800;">Verify your email</h1>
                <p style="margin:14px 0 0;color:#51434a;font-size:15px;line-height:1.7;">
                  Hi {greeting}, use this code to finish creating your V-Prep account.
                </p>
              </td>
            </tr>
            <tr>
              <td align="center" style="padding:22px 30px 8px;">
                <table role="presentation" cellspacing="0" cellpadding="0">
                  <tr>{digits}</tr>
                </table>
                <p style="margin:18px 0 0;color:#84727b;font-size:13px;line-height:1.6;">
                  This code expires in <strong style="color:#1e1b17;">10 minutes</strong>.
                </p>
              </td>
            </tr>
            <tr>
              <td style="padding:24px 30px 32px;">
                <div style="border-radius:16px;background:#faf2ea;border:1px solid #e8d8e0;padding:16px 18px;">
                  <p style="margin:0;color:#51434a;font-size:13px;line-height:1.65;">
                    If you did not request this email, you can ignore it. Your account will not be created unless this code is entered in the app.
                  </p>
                </div>
              </td>
            </tr>
          </table>
          <p style="margin:18px 0 0;color:#84727b;font-size:12px;line-height:1.6;">
            Sent by V-Prep. Please do not share this code with anyone.
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>"""


def _build_resend_payload(email: str, code: str, display_name: str | None) -> dict[str, Any]:
    settings = get_settings()
    payload: dict[str, Any] = {
        "from": _sender(),
        "to": [email],
        "subject": "Your V-Prep verification code",
        "html": _html_verification_email(code, display_name),
        "text": _text_verification_email(code, display_name),
        "tags": [
            {"name": "category", "value": "email_verification"},
            {"name": "product", "value": "vprep"},
        ],
    }
    if settings.RESEND_REPLY_TO:
        payload["reply_to"] = [settings.RESEND_REPLY_TO]
    return payload


def send_verification_code(email: str, code: str, display_name: str | None = None) -> bool:
    """Send an email verification code through Resend.

    Returns True when Resend accepted the request. In local development without
    a Resend API key, the code is logged and returned by the auth endpoint for
    setup/testing.
    """
    settings = get_settings()
    if not settings.resend_configured:
        logger.warning("[EmailVerification] Resend not configured; code for %s is %s", email, code)
        return False

    api_url = settings.RESEND_API_URL.rstrip("/")
    payload = _build_resend_payload(email, code, display_name)

    with httpx.Client(timeout=20) as client:
        response = client.post(
            f"{api_url}/emails",
            headers={
                "Authorization": f"Bearer {settings.RESEND_API_KEY}",
                "Content-Type": "application/json",
                "Idempotency-Key": f"vprep-email-verification-{uuid4()}",
            },
            json=payload,
        )

    if response.status_code == 403 and settings.is_development and "testing emails" in response.text.lower():
        logger.warning(
            "[EmailVerification] Resend sandbox rejected %s; returning local dev code instead. "
            "Verify a Resend domain before production email delivery.",
            email,
        )
        return False

    if response.status_code >= 400:
        logger.error(
            "[EmailVerification] Resend send failed for %s: status=%s body=%s",
            email,
            response.status_code,
            response.text,
        )
        response.raise_for_status()

    data = response.json()
    logger.info("[EmailVerification] sent via Resend to %s (id=%s)", email, data.get("id"))
    return True
