import { state } from '../core/state.ts';
import { api } from '../core/api.ts';
import { has } from '../core/access.ts';
import { esc, badge, button, field, input, message } from '../ui/components.ts';
import { icon } from '../ui/icons.ts';
import { modal, close } from '../ui/dialog.ts';
import { heading } from '../ui/layout.ts';
import { guidanceInfo, guidedField } from '../ui/field-guidance.ts';
import { panel, note, pagedCollection } from '../ui/widgets.ts';
/** LDAP settings follow QA Portal's connection, trust, profile and test sections. */
export async function ldapPage() {
  const request = state.routeNumber, data = await api('/admin/ldap');
  if (request !== state.routeNumber || !state.identity) return '';
  state.view.ldap = data;
  const certificateDetails = (data.ca_certificates || []).map((c) =>
    `<p><strong>${esc(c.subject)}</strong><br>Issuer: ${esc(c.issuer)}<br>Valid: ${esc(c.not_valid_before)} – ${esc(c.not_valid_after)}<br><span class="small ldap-cert-fingerprint">SHA-256: ${esc(c.fingerprint_sha256)}</span></p>`).join('');
  const demo = data.demo?.enabled
    ? note(`UAT demo LDAP is enabled for usernames beginning with ${esc(data.demo.prefix)}, for example ${esc(data.demo.prefix)}01. Use the configured demo LDAP password. Each new username confirms email and department, then waits for administrator-approved roles. Demo authentication is separate from the real directory connection test.`)
    : '';
  return heading('LDAP / Active Directory settings', 'Manage the directory connection, certificate trust and account lookup.') +
    `<div class="mb24">${note(data.source === 'database' ? 'Saved database configuration is active and applies immediately.' : 'Environment bootstrap configuration is active. Save this form to make database settings authoritative.')}</div>` +
    (data.bind_password_unavailable ? `<div class="mb24">${note('The deployment secret changed. Enter the bind password again and save before directory sign-ins can succeed.')}</div>` : '') +
    `<form id="ldap">${panel('Directory connection', `
      <label class="check-label"><input type="checkbox" name="enabled" ${data.enabled ? 'checked' : ''}> Enable LDAP authentication</label>
      <p class="small muted">Standard accounts continue to use their portal passwords.</p>
      <div class="form-grid">
        ${guidedField('Directory server', input('server_uri', data.server_uri, 'text', 'placeholder="ldaps://directory.bank:636"'),
          'Enter the directory endpoint approved by your administrator, using a hostname that matches its TLS certificate.',
          'For an LDAPS directory, an endpoint may look like ldaps://directory.bank.example:636.',
          'An explicit ldap:// or ldaps:// scheme takes priority over TLS / SSL.')}
        ${guidedField('TLS / SSL for a hostname', `<select name="use_ssl"><option value="true" ${data.use_ssl ? 'selected' : ''}>True</option><option value="false" ${!data.use_ssl ? 'selected' : ''}>False</option></select>`,
          'This setting chooses TLS when Directory server is entered as a hostname without a protocol scheme.',
          'With directory.bank.example as the hostname, select True if the directory uses LDAPS.')}
        ${guidedField('Base DN', input('base_dn', data.base_dn),
          'Enter the directory branch where the service account is authorised to search for employee accounts.',
          'A directory team may supply OU=Employees,DC=bank,DC=example.')}
        ${guidedField('Read-only bind DN', input('bind_dn', data.bind_dn, 'text', 'autocomplete="off"'),
          'Enter the distinguished name of the approved directory service account used for employee lookup.',
          'The directory team may provide CN=Portal Lookup,OU=Service Accounts,DC=bank,DC=example.')}
        ${field('Bind password', input('bind_password', '', 'password', 'autocomplete="new-password"'), data.has_bind_password ? 'A password is saved. Leave blank to retain it.' : 'Required for service-account search.')}
        ${guidedField('User search filter', input('user_search_filter', data.user_search_filter),
          'Tell the directory how to find a user from their sign-in name. The portal substitutes the entered username during lookup.',
          'For Active Directory, (sAMAccountName={username}) matches the employee’s account name.')}
        ${guidedField('Or: direct user DN template', input('user_dn_template', data.user_dn_template),
          'Use this when the directory team provides a predictable distinguished name for each employee.',
          'For a directory that uses the UID, the template might be uid={username},OU=Employees,DC=bank,DC=example.',
          'Use {username} exactly once. Service-account search takes priority when both Base DN and Bind DN are set.', 'full')}
      </div>
      <div class="field-label-row"><label class="check-label"><input type="checkbox" name="start_tls" ${data.start_tls ? 'checked' : ''}> Upgrade ldap:// connections with StartTLS</label>
        ${guidanceInfo('Upgrade ldap:// connections with StartTLS', 'Enable StartTLS when your directory expects a connection upgrade before authentication.',
          'Use it for an approved ldap:// endpoint whose directory team requires StartTLS.')}</div>
      <p class="small muted">LDAPS and StartTLS verify the certificate chain and directory hostname.</p>
      <p id="ldap-transport-warning" class="inline-error" role="alert" ${directoryUsesTls(data) || !data.enabled ? 'hidden' : ''}>This LDAP connection is not encrypted. Directory credentials may travel without transport encryption. Use LDAPS or StartTLS where supported.</p>
    `)}
    <div class="mt24">${panel('LDAP TLS CA certificate', `
      <p>${esc(data.ca_certificate_source === 'uploaded' ? 'Uploaded CA certificate active: ' + data.ca_certificate_name : data.ca_certificate_source === 'server_file' ? 'Server-managed CA certificate active: ' + data.ca_certificate_name : 'System trust store active')}</p>
      <p class="small muted">Upload the issuing CA from this device. The certificate contents are saved; your local file path is never used. A CA upload does not correct a directory hostname mismatch.</p>
      <div class="form-grid">
        ${guidedField('CA certificate action', `<select name="ca_certificate_action"><option value="keep">Keep current trust source</option><option value="replace">Replace with selected certificate</option><option value="remove">Remove custom CA and use system trust</option></select>`,
          'Choose how the portal should trust your directory server’s certificate for future connections.',
          'If the bank rotates its issuing CA, select Replace with selected certificate and upload the new approved CA file.')}
        ${field('Choose CA certificate', '<input type="file" name="ca_upload" accept=".cer,.crt,.pem" aria-label="Choose LDAP CA certificate">', 'PEM bundle or DER certificate; up to 1 MiB. Private keys are rejected.')}
      </div>
      ${certificateDetails ? `<details><summary>View certificate details (${data.ca_certificate_count})</summary>${certificateDetails}</details>` : ''}
    `)}</div>
    <div class="mt24">${panel('LDAP attributes', `<div class="form-grid">${field('Department code attribute',input('attr_department_code',data.attr_department_code,'text','required maxlength="100"'),'Checked against the approved LDAP department code.')}${field('Work email attribute',input('attr_email',data.attr_email || 'mail','text','required maxlength="100"'),'Usually mail. Used to prefill work email for profile confirmation.')}</div>`)}</div>
    <div class="mt24">${panel('Test before saving', `
      <p class="small muted">Test the values currently shown, including unsaved certificate changes. Test credentials are used once. Testing does not create an account or save the configuration.</p>
      <div class="form-grid">
        ${field('Test username', input('test_username', '', 'text', 'autocomplete="off"'))}
        ${field('Test user password', input('test_password', '', 'password', 'autocomplete="new-password"'))}
      </div>
      <button class="btn" type="button" data-action="ldap-test">Test connection</button>
      <p id="ldap-test-result" role="status"></p>
    `)}</div>
    ${demo ? `<div class="mt24">${demo}</div>` : ''}
    <div class="mt24">${note('New LDAP users confirm their work profile and wait for administrator-approved roles and scope. Directory passwords are never stored locally. Keep a Standard administrator account available for recovery.')}</div>
    <p class="inline-error" id="form-error" role="alert"></p>
    <div class="wizard-footer"><span class="small muted">Bind secrets remain encrypted.</span><button class="btn primary" type="submit">Save LDAP configuration</button></div></form>`;
}

function directoryUsesTls(values) {
  const uri = values.server_uri.trim().toLowerCase();
  return uri.startsWith('ldaps://') || (uri.startsWith('ldap://') ? values.start_tls : values.use_ssl || values.start_tls);
}

export function syncLdapForm(event) {
  const form = event.target.closest?.('#ldap') as HTMLFormElement | null;
  if (!form) return;
  const fields = form.elements as any;
  if (event.target.name === 'ca_upload' && fields.ca_upload.files.length)
    fields.ca_certificate_action.value = 'replace';
  const warning = form.querySelector<HTMLElement>('#ldap-transport-warning');
  if (warning) warning.hidden = !fields.enabled.checked || directoryUsesTls({
    server_uri: fields.server_uri.value, use_ssl: fields.use_ssl.value === 'true', start_tls: fields.start_tls.checked,
  });
}

async function ldapPayload(form: HTMLFormElement) {
  const fields = form.elements as any;
  const values = Object.fromEntries(new FormData(form)) as any;
  delete values.ca_upload;
  delete values.test_username;
  delete values.test_password;
  values.enabled = fields.enabled.checked;
  values.use_ssl = fields.use_ssl.value === 'true';
  values.start_tls = fields.start_tls.checked;
  if (values.ca_certificate_action === 'replace') {
    const file = fields.ca_upload.files[0];
    if (!file || !file.size || file.size > 1024 * 1024)
      throw new Error('Choose a non-empty CA certificate file up to 1 MiB.');
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    values.ca_certificate_data = btoa(binary);
    values.ca_certificate_name = file.name;
  }
  return values;
}
export async function applicationsPage() {
  const request = state.routeNumber,
    rows = await api('/applications');
  if (request !== state.routeNumber || !state.identity) return '';
  state.view.links = rows;
  return (
    heading(
      'Connected applications',
      'Open bank-approved applications from this portal.',
      has('ADMIN') ? button('application', 'Add application', '', 'primary') : '',
    ) +
    pagedCollection(rows.map((row) => {
      const available = Boolean(row.active_flag && row.url);
      const stateLabel = available ? 'AVAILABLE' : row.configured ? 'INACTIVE' : 'CONFIGURATION_PENDING';
      return `<section class="connection-card"><div class="row between"><span class="connection-icon">${icon('external')}</span>${badge(stateLabel)}</div>
        <h3>${esc(row.name)}</h3>${row.description?.trim() ? `<p>${esc(row.description)}</p>` : ''}
        <div class="actions">${available ? `<a class="btn primary" href="${esc(row.url)}" target="_blank" rel="noopener noreferrer">Open application ${icon('external')}</a>` : ''}
        ${has('ADMIN') ? button('application', 'Manage application', `data-id="${esc(row.id)}" aria-label="Manage ${esc(row.name)}"`) : ''}</div></section>`;
    }), {pageKey:'applications',className:'grid-3',label:'applications'})
  );
}
export function settingsHandlers({ render }) {
  return {
    actions: {
      'ldap-test': async (_data, target) => {
        const form = target.closest('form') as HTMLFormElement;
        const fields = form.elements as any;
        const result = form.querySelector<HTMLElement>('#ldap-test-result');
        target.disabled = true;
        try {
          result.textContent = 'Testing directory connection…';
          const values = await ldapPayload(form);
          if (!fields.test_username.value.trim() || !fields.test_password.value)
            throw new Error('Enter a test username and test user password.');
          const response = await api('/admin/ldap/test', 'POST', { ...values,
            test_username: fields.test_username.value, test_password: fields.test_password.value });
          result.textContent = response.message + (response.email_available === undefined ? '' : response.email_available
            ? ' The mapped email attribute returned a work email.' : ' The mapped email attribute returned no usable work email.');
        } catch (error) {
          result.textContent = error.message;
        } finally {
          fields.test_password.value = '';
          target.disabled = false;
        }
      },
      application: ({ id }) => {
        const row = state.view.links.find((r) => r.id === id);
        if (!has('ADMIN') || (id && !row)) return;
        state.view.link = row?.id;
        modal(
          row ? 'Manage application' : 'Add application',
          `<div class="form-grid">
            ${field('Application name', input('name', row?.name || '', 'text', 'required maxlength="250"'))}
            ${field('Application code', input('code', row?.code || '', 'text', row ? 'readonly' : 'required maxlength="40"'), 'Use a permanent code with letters, numbers, dots, hyphens or underscores.')}
            ${field('Description', `<textarea name="description" maxlength="4000">${esc(row?.description?.trim() || '')}</textarea>`, '', 'full')}
            ${guidedField('Bank-approved HTTPS address', input('url', row?.url || '', 'url', 'maxlength="1000"'),
              'Enter the approved destination users should open from Retained applications.',
              'For an approved records portal, enter its HTTPS landing page, such as https://records.bank.example.',
              'Required when making the link available.', 'full')}
            <label class="check-label full"><input type="checkbox" name="active_flag" ${row?.active_flag && row.url ? 'checked' : ''}> Make link available</label>
          </div>`,
          'application',
          row ? 'Save changes' : 'Add application',
          'The connected application manages its own access permissions.',
        );
      },
    },
    forms: {
      ldap: async (form) => {
        await api('/admin/ldap', 'PUT', await ldapPayload(form));
        message('LDAP configuration saved. Directory credentials remain encrypted.');
        await render();
      },
      application: async (form) => {
        const id = state.view.link;
        const payload = {
          name: form.elements.name.value,
          description: form.elements.description.value,
          url: form.elements.url.value || null,
          active_flag: form.elements.active_flag.checked,
          ...(!id ? {code: form.elements.code.value} : {}),
        };
        await api('/applications' + (id ? '/' + encodeURIComponent(id) : ''), id ? 'PATCH' : 'POST', payload);
        close();
        message(id ? 'Application updated.' : 'Application added.');
        await render();
      },
    },
  };
}
