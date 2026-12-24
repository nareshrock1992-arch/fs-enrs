/**
 * Request body for saving the Telephony Gateways form.
 *
 * On edit, "Default outbound" is sent only when the admin changed it. The form keeps the
 * value from when it was opened; sending that old value back could undo a change another
 * admin made in the meantime (e.g. leave the tenant with no default gateway). Unchanged =
 * left out, so the server keeps what is stored.
 */
export function gatewayPayload(form, original) {
  const payload = {
    ...form,
    port: Number(form.port) || 5060,
    // Trim whitespace; send null (not '') so the backend stores NULL for gateways that
    // rely on the FS_SIP_DOMAIN global fallback instead.
    sip_domain: (form.sip_domain || '').trim() || null,
  };
  if (original?.id && payload.is_default_outbound === original.is_default_outbound) {
    delete payload.is_default_outbound;
  }
  return payload;
}
