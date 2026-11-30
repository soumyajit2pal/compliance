"""Convert SMTP exceptions into bounded reason codes and safe Admin guidance."""
import errno
import smtplib
import socket
import ssl
import re


class SMTPFailure(Exception):
    def __init__(self, code, transient):
        super().__init__(code)
        self.code = code
        self.transient = transient


def smtp_reply(stage, code):
    if isinstance(code, int) and 100 <= code <= 599:
        return f'SMTP_{stage}_{code}', 400 <= code < 500
    return 'SMTP_INVALID_REPLY', True


def error_code(exc, stage='MESSAGE'):
    if isinstance(exc, SMTPFailure):
        return exc.code, exc.transient
    if stage == 'TRUST':
        return 'TLS_TRUST_BUNDLE', False
    if isinstance(exc, ssl.SSLCertVerificationError):
        return 'TLS_CERTIFICATE', False
    if isinstance(exc, ssl.SSLError):
        return 'TLS_HANDSHAKE', False
    if isinstance(exc, socket.gaierror):
        return 'DNS_LOOKUP_FAILED', True
    if isinstance(exc, ConnectionRefusedError):
        return 'CONNECTION_REFUSED', True
    if isinstance(exc, smtplib.SMTPServerDisconnected):
        if isinstance(exc.__context__, TimeoutError):
            return 'RELAY_TIMEOUT', True
        return 'RELAY_DISCONNECTED', True
    if isinstance(exc, TimeoutError) or getattr(exc, 'errno', None) == errno.ETIMEDOUT:
        return 'RELAY_TIMEOUT', True
    if isinstance(exc, smtplib.SMTPAuthenticationError):
        return smtp_reply('AUTH', exc.smtp_code)
    if isinstance(exc, smtplib.SMTPRecipientsRefused):
        # The portal sends one recipient per job.
        code, _ = next(iter(exc.recipients.values()), (None, None))
        return smtp_reply('RECIPIENT', code)
    if isinstance(exc, smtplib.SMTPSenderRefused):
        return smtp_reply('SENDER', exc.smtp_code)
    if isinstance(exc, smtplib.SMTPHeloError):
        return smtp_reply('GREETING', exc.smtp_code)
    if isinstance(exc, smtplib.SMTPConnectError):
        return smtp_reply('CONNECT', exc.smtp_code)
    if isinstance(exc, smtplib.SMTPNotSupportedError):
        return f'SMTP_{stage}_UNSUPPORTED', False
    if isinstance(exc, smtplib.SMTPResponseException):
        return smtp_reply(stage, exc.smtp_code)
    if isinstance(exc, smtplib.SMTPException) and stage == 'AUTH':
        return 'SMTP_AUTH_INCOMPLETE', True
    if getattr(exc, 'errno', None) in (errno.ENETUNREACH, errno.EHOSTUNREACH):
        return 'NETWORK_UNREACHABLE', True
    if isinstance(exc, OSError):
        return 'RELAY_UNAVAILABLE', True
    return 'PROCESSING_ERROR', True


REASONS = {
    'DNS_LOOKUP_FAILED': ('SMTP host could not be resolved', 'Check SMTP host and DNS from the server running the notification worker.'),
    'CONNECTION_REFUSED': ('Connection to the SMTP port was refused', 'Check SMTP host and Port. Ask the mail administrator whether the relay is listening and allows connections from the notification worker.'),
    'NETWORK_UNREACHABLE': ('The notification worker could not reach the SMTP network', 'Check the network route and firewall rules between the worker and the relay.'),
    'RELAY_TIMEOUT': ('The SMTP relay did not respond in time', 'Check the relay, firewall and the Port and Transport combination. If the relay is reachable but slow, review Timeout (seconds).'),
    'RELAY_DISCONNECTED': ('The SMTP connection closed before the relay accepted the message', 'Check Port and Transport, then ask the mail administrator to check the relay log at the last attempt time.'),
    'TLS_TRUST_BUNDLE': ('The SMTP certificate trust bundle could not be loaded', 'Ask the deployment administrator to check the configured certificate bundle and the worker’s read access.'),
    'TLS_CERTIFICATE': ('The SMTP relay certificate could not be verified', 'Check that SMTP host matches the certificate. Ask the mail administrator to check expiry and the certificate chain and the deployment administrator to check the trusted CA bundle.'),
    'TLS_HANDSHAKE': ('A secure connection to the SMTP relay could not be established', 'Check the relay’s TLS support and its Port and Transport combination, including whether it expects STARTTLS or Implicit TLS.'),
    'SMTP_TLS_UNSUPPORTED': ('The relay did not offer STARTTLS', 'Check the approved SMTP port and transport with the mail administrator.'),
    'SMTP_AUTH_UNSUPPORTED': ('The relay did not offer SMTP authentication', 'Confirm whether this relay uses a service credential or allows the notification worker by network address. Check Port and Transport.'),
    'SMTP_AUTH_INCOMPLETE': ('SMTP authentication could not complete', 'Ask the mail administrator to check the authentication methods allowed for the service account and inspect the relay log.'),
    'SMTP_MESSAGE_UNSUPPORTED': ('The relay lacks an SMTP capability this message requires', 'Ask the mail administrator to check the relay’s advertised capabilities.'),
    'SMTP_INVALID_REPLY': ('The relay returned an invalid SMTP reply', 'Confirm that SMTP host and Port point to an SMTP service and match its Transport setting.'),
    'RELAY_UNAVAILABLE': ('The SMTP connection failed', 'Check SMTP host, Port and Transport. Compare the last attempt time with the relay and notification worker logs.'),
    'TLS_OR_RELAY_CAPABILITY': ('The SMTP connection failed during TLS or capability negotiation', 'Confirm Port and Transport and ask the mail administrator to check TLS, certificate trust and the relay’s advertised capabilities.'),
    'SMTP_AUTHENTICATION': ('The relay did not accept SMTP authentication', 'Check Username and re-enter the approved SMTP password. Confirm SMTP authentication is enabled for this account.'),
    'RECIPIENT_REJECTED': ('The relay rejected the recipient address', 'Check Recipient and confirm the mailbox and relay policy with the mail administrator.'),
    'PROCESSING_ERROR': ('The portal could not prepare or send the email', 'Ask the deployment administrator to check the notification worker log using the Job ID and last attempt time.'),
    'CLAIM_EXPIRED': ('The notification worker did not finish the job within its attempts', 'Check the worker log and confirm whether the relay accepted the message before queuing a retry.'),
    'EXPIRED': ('The email passed its delivery window', 'For a test email, return to Email settings and send a new test.'),
    'DIGEST_OUTDATED': ('The daily reminder is past its scheduled day', 'Open My decisions for work that is still pending.'),
    'NO_PENDING_DECISIONS': ('No decisions were pending when the reminder was prepared', 'The reminder needed no delivery.'),
    'ACCOUNT_UNAVAILABLE': ('The recipient account is unavailable', 'Check the account status in Users & access.'),
    'NO_CONFIRMED_EMAIL': ('The recipient has no confirmed email address', 'Check the user’s approved email address in Users & access.'),
    'ACCESS_CHANGED': ('The recipient’s access changed before the email was sent', 'Check the recipient’s current role and department scope if they still need to act.'),
    'EVENT_OUTDATED': ('The notification no longer applies', 'Open the linked record in the portal to check its current stage or owner.'),
    'RECORD_UNAVAILABLE': ('The linked record is unavailable for delivery', 'Check the record and the recipient’s current access.'),
}

REPLY_STAGES = {
    'CONNECT': ('The relay declined the SMTP connection', 'Check whether the relay is available and allows connections from the notification worker.'),
    'GREETING': ('The relay declined the SMTP greeting', 'Ask the mail administrator to check the relay’s greeting and network policy.'),
    'TLS': ('The relay declined STARTTLS', 'Check Port and Transport and ask the mail administrator to check whether TLS is available.'),
    'AUTH': REASONS['SMTP_AUTHENTICATION'],
    'SENDER': ('The relay rejected the sender address', 'Check Sender email and ask the mail administrator whether the service account can send from that address.'),
    'RECIPIENT': REASONS['RECIPIENT_REJECTED'],
    'MESSAGE': ('The relay did not accept the message', 'Ask the mail administrator to check relay limits and mail policy at the last attempt time.'),
}

SMTP_REPLY = re.compile(r'SMTP_(?:(CONNECT|GREETING|TLS|AUTH|SENDER|RECIPIENT|MESSAGE)_)?([1-5][0-9]{2})')


def describe(code):
    if not code:
        return None
    reply = SMTP_REPLY.fullmatch(code)
    if reply:
        stage, number = reply.groups()
        summary, next_step = REPLY_STAGES.get(stage, (
            'The relay returned an SMTP error', 'Ask the mail administrator to check the reply code and last attempt time in the relay log.'))
        return {'summary': summary, 'next_step': next_step, 'smtp_reply': int(number)}
    summary, next_step = REASONS.get(code, (
        'Email delivery needs attention', 'Ask the deployment administrator to check the notification worker log using the Job ID.'))
    return {'summary': summary, 'next_step': next_step, 'smtp_reply': None}
