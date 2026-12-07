// SPDX-License-Identifier: AGPL-3.0-only

// TLS certificate failures, told apart from other connection failures for IMAP and SMTP so a
// person linking an account learns the server's certificate is the problem, not its address.

/**
 * Node's certificate verification failures (`CERT_HAS_EXPIRED`, `DEPTH_ZERO_SELF_SIGNED_CERT`,
 * `ERR_TLS_CERT_ALTNAME_INVALID`, ...). Nodemailer keeps the system code as `originalCode`, or,
 * for a STARTTLS upgrade, only in the message; ImapFlow passes the socket's error on as is.
 */
export function isCertificateError(error: unknown): boolean {
  const { code, originalCode, message } = (error ?? {}) as {
    code?: unknown;
    originalCode?: unknown;
    message?: unknown;
  };
  const codes = [code, originalCode].filter((c): c is string => typeof c === 'string');
  if (
    codes.some((c) =>
      /^(ERR_TLS_CERT_ALTNAME_INVALID|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(GET_ISSUER_CERT|VERIFY_LEAF_SIGNATURE)|ERR_TLS_CERT)/.test(
        c,
      ),
    )
  )
    return true;
  return (
    typeof message === 'string' &&
    /certificate|altnames|self[- ]signed|unable to verify|unable to get (local )?issuer/i.test(
      message,
    )
  );
}
