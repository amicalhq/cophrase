// SPDX-License-Identifier: AGPL-3.0-only

// Identities for the fake server: send-as aliases (each mailbox's primary address as a provider
// alias, plus IMAP user identities), signatures (user-made, and provider imports seeded by
// tests), templates, contact suggestions and "Remove from suggestions". It follows the real
// server's rules where clients can see them (who may change what, conflicts, unknown template
// variables, ranking); it is not a reference implementation.
import {
  COMPOSE_COMMANDS,
  COMPOSE_ENTITIES,
  ContactLookupQuery,
  ContactSuggestQuery,
  MAIL_COMMANDS,
  SaveContactPayload,
  SetAutoReplyPayload,
  type AutoReply,
  type AutoReplyResponse,
  type ContactLookupResponse,
  type ProviderContact,
  type SaveContactResult,
  CreateAliasPayload,
  CreateSignaturePayload,
  CreateTemplatePayload,
  DeleteAliasPayload,
  DeleteSignaturePayload,
  DeleteTemplatePayload,
  SetContactHiddenPayload,
  UpdateAliasPayload,
  UpdateSignaturePayload,
  UpdateTemplatePayload,
  templateVariables,
  type CommandResponse,
  type ContactSuggestion,
  type ContactSuggestResponse,
  type DraftAttachment,
  type ErrorCode,
  type MailProvider,
  type ScopeType,
  type SendAsAlias,
  type Signature,
  type StoredAttachment,
  type Template,
  type TransportResponse,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';

export interface IdentityHost {
  organizationId: Id<'org'>;
  userId: Id<'usr'>;
  append(change: {
    scopeType: ScopeType;
    scopeId: string;
    entity: string;
    entityId: string;
    op: 'upsert' | 'delete';
    revision: number;
    data?: unknown;
    commandId?: Id<'cmd'>;
  }): string;
  mailboxes(): {
    id: Id<'mbx'>;
    address: string;
    displayName: string | null;
    /** User identities can be added to IMAP mailboxes only. */
    provider?: MailProvider;
    autoReplies?: boolean;
    contactsWrite?: boolean;
  }[];
}

type Respond = (status: number, body: unknown) => TransportResponse;

interface FakeContact extends ContactSuggestion {
  hidden: boolean;
  /** Saved in a provider contact (`mail.contact.save`): suggested without any mail. */
  saved?: boolean;
  lastSentAt: string | null;
  lastReceivedAt: string | null;
}

/** Same ranking as the server: sent-to first, then count weighted by recency (30-day half-life). */
const HALF_LIFE_MS = 30 * 86_400_000;
function frecency(count: number, at: string | null): number {
  return Math.log(Math.max(count, 1)) + ((at ? Date.parse(at) : 0) * Math.LN2) / HALF_LIFE_MS;
}

function storedAttachments(list: readonly DraftAttachment[]): StoredAttachment[] {
  return list.map((attachment, index) => ({
    ...attachment,
    contentId: attachment.inline
      ? (attachment.contentId ?? `${attachment.blobId}.${index}@inline`)
      : null,
  }));
}

export class FakeIdentity {
  readonly #host: IdentityHost;
  readonly #aliases = new Map<Id<'sas'>, SendAsAlias>();
  readonly #signatures = new Map<Id<'sig'>, Signature>();
  readonly #templates = new Map<Id<'tpl'>, Template>();
  readonly #contacts = new Map<string, FakeContact>();
  readonly #seededMailboxes = new Set<Id<'mbx'>>();
  /** Per mailbox: automatic replies and provider contacts, as the provider would hold them. */
  readonly #autoReplies = new Map<Id<'mbx'>, AutoReply>();
  readonly #providerContacts = new Map<Id<'mbx'>, Map<string, ProviderContact>>();
  #nextContact = 0;

  constructor(host: IdentityHost) {
    this.#host = host;
  }

  /** Each mailbox's primary address as a verified provider alias (what a refresh stores). */
  #seed() {
    for (const mailbox of this.#host.mailboxes()) {
      if (this.#seededMailboxes.has(mailbox.id)) continue;
      this.#seededMailboxes.add(mailbox.id);
      const alias: SendAsAlias = {
        id: newId('sas'),
        mailboxId: mailbox.id,
        address: mailbox.address,
        displayName: mailbox.displayName,
        replyTo: null,
        isPrimary: true,
        isDefault: true,
        verified: true,
        source: 'provider',
        defaultSignatureId: null,
        revision: 1,
      };
      this.#aliases.set(alias.id, alias);
    }
  }

  get aliases(): SendAsAlias[] {
    this.#seed();
    return [...this.#aliases.values()];
  }

  get signatures(): Signature[] {
    return [...this.#signatures.values()];
  }

  get templates(): Template[] {
    return [...this.#templates.values()];
  }

  /** Whether an address is hidden from suggestions. */
  isHidden(address: string): boolean {
    return this.#contacts.get(address.toLowerCase())?.hidden ?? false;
  }

  // ---- Test controls -------------------------------------------------------------------------

  /** A provider alias as a refresh would add it (Gmail send-as); returns it. */
  seedProviderAlias(
    mailboxId: Id<'mbx'>,
    alias: { address: string; displayName?: string | null; replyTo?: string | null },
  ): SendAsAlias {
    this.#seed();
    const row: SendAsAlias = {
      id: newId('sas'),
      mailboxId,
      address: alias.address,
      displayName: alias.displayName ?? null,
      replyTo: alias.replyTo ?? null,
      isPrimary: false,
      isDefault: false,
      verified: true,
      source: 'provider',
      defaultSignatureId: null,
      revision: 1,
    };
    this.#aliases.set(row.id, row);
    this.#host.append({
      scopeType: 'mailbox',
      scopeId: mailboxId,
      entity: COMPOSE_ENTITIES.sendAsAlias,
      entityId: row.id,
      op: 'upsert',
      revision: 1,
      data: row,
    });
    return row;
  }

  /** A signature imported from the provider for an alias (read-only); becomes its default. */
  seedProviderSignature(aliasId: Id<'sas'>, html: string): Signature {
    this.#seed();
    const alias = this.#aliases.get(aliasId);
    if (!alias) throw new Error(`No alias ${aliasId}`);
    const signature: Signature = {
      id: newId('sig'),
      userId: this.#host.userId,
      name: alias.address,
      source: 'provider',
      aliasId,
      doc: null,
      html,
      attachments: [],
      revision: 1,
    };
    this.#signatures.set(signature.id, signature);
    this.#host.append({
      scopeType: 'user',
      scopeId: this.#host.userId,
      entity: COMPOSE_ENTITIES.signature,
      entityId: signature.id,
      op: 'upsert',
      revision: 1,
      data: signature,
    });
    if (!alias.defaultSignatureId) {
      const next = { ...alias, defaultSignatureId: signature.id, revision: alias.revision + 1 };
      this.#aliases.set(aliasId, next);
      this.#host.append({
        scopeType: 'mailbox',
        scopeId: next.mailboxId,
        entity: COMPOSE_ENTITIES.sendAsAlias,
        entityId: next.id,
        op: 'upsert',
        revision: next.revision,
        data: next,
      });
    }
    return signature;
  }

  /** Adds addresses to the suggestion index (sent-to counts rank first). */
  seedContacts(contacts: Array<Partial<ContactSuggestion> & { address: string }>) {
    for (const contact of contacts) {
      const address = contact.address.toLowerCase();
      const sentCount = contact.sentCount ?? 0;
      const receivedCount = contact.receivedCount ?? 0;
      const at = contact.lastContactedAt ?? null;
      this.#contacts.set(address, {
        address,
        name: contact.name ?? null,
        sentCount,
        receivedCount,
        lastContactedAt: at,
        lastSentAt: sentCount > 0 ? at : null,
        lastReceivedAt: receivedCount > 0 ? at : null,
        hidden: this.#contacts.get(address)?.hidden ?? false,
      });
    }
  }

  // ---- Snapshots -----------------------------------------------------------------------------

  snapshotRows(entity: string, scopeType: string, scopeId: string) {
    const rows = <T extends { id: string; revision: number }>(list: T[]) =>
      list.map((row) => ({ entityId: row.id, revision: row.revision, data: row }));
    const ownUser = scopeType === 'user' && scopeId === this.#host.userId;
    switch (entity) {
      case COMPOSE_ENTITIES.sendAsAlias:
        return scopeType === 'mailbox'
          ? rows(this.aliases.filter((alias) => alias.mailboxId === scopeId))
          : [];
      case COMPOSE_ENTITIES.signature:
        return ownUser ? rows([...this.#signatures.values()]) : [];
      case COMPOSE_ENTITIES.template: {
        const all = [...this.#templates.values()];
        if (ownUser) return rows(all.filter((template) => template.visibility === 'private'));
        if (scopeType === 'organization' && scopeId === this.#host.organizationId)
          return rows(all.filter((template) => template.visibility === 'organization'));
        return [];
      }
      default:
        return undefined;
    }
  }

  #emit(
    entity: string,
    scope: { type: ScopeType; id: string },
    id: string,
    revision: number,
    data: unknown,
    commandId: Id<'cmd'>,
  ): string {
    return this.#host.append({
      scopeType: scope.type,
      scopeId: scope.id,
      entity,
      entityId: id,
      op: data === undefined ? 'delete' : 'upsert',
      revision,
      ...(data === undefined ? {} : { data }),
      commandId,
    });
  }

  #templateScope(template: Template): { type: ScopeType; id: string } {
    return template.visibility === 'organization'
      ? { type: 'organization', id: this.#host.organizationId }
      : { type: 'user', id: this.#host.userId };
  }

  // ---- Commands ------------------------------------------------------------------------------

  command(command: { id: Id<'cmd'>; type: string; payload: unknown }): CommandResponse | undefined {
    this.#seed();
    const reject = (
      code: ErrorCode,
      message: string,
      details?: Record<string, unknown>,
    ): CommandResponse => ({
      id: command.id,
      status: 'rejected',
      error: { code, message, ...(details ? { details } : {}) },
    });
    const applied = (seq: string | undefined, result?: unknown): CommandResponse => ({
      id: command.id,
      status: 'applied',
      ...(seq ? { seq } : {}),
      ...(result !== undefined ? { result } : {}),
    });
    const user = { type: 'user' as const, id: this.#host.userId };
    const unknownVariable = (...texts: string[]) => {
      const { unknown } = templateVariables(texts.join('\n'));
      return unknown.length > 0
        ? reject('bad_request', `Unknown variable: {{${unknown[0]}}}`, { unknown })
        : undefined;
    };
    switch (command.type) {
      case COMPOSE_COMMANDS.createSignature: {
        const p = CreateSignaturePayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        if (this.#signatures.has(p.data.id)) return reject('conflict', 'Signature id unavailable');
        if ((p.data.attachments ?? []).some((attachment) => !attachment.inline))
          return reject('bad_request', 'A signature carries inline images only');
        const signature: Signature = {
          id: p.data.id,
          userId: this.#host.userId,
          name: p.data.name.trim() || 'Signature',
          source: 'user',
          aliasId: null,
          doc: p.data.body.doc,
          html: p.data.body.html,
          attachments: storedAttachments(p.data.attachments ?? []),
          revision: 1,
        };
        this.#signatures.set(signature.id, signature);
        return applied(
          this.#emit(COMPOSE_ENTITIES.signature, user, signature.id, 1, signature, command.id),
          signature,
        );
      }
      case COMPOSE_COMMANDS.updateSignature: {
        const p = UpdateSignaturePayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const current = this.#signatures.get(p.data.id);
        if (!current) return reject('not_found', 'Signature not found');
        if (current.source === 'provider')
          return reject('bad_request', 'Imported signatures change at the provider');
        if ((p.data.attachments ?? []).some((attachment) => !attachment.inline))
          return reject('bad_request', 'A signature carries inline images only');
        const signature: Signature = {
          ...current,
          ...(p.data.name !== undefined ? { name: p.data.name.trim() || current.name } : {}),
          ...(p.data.body ? { doc: p.data.body.doc, html: p.data.body.html } : {}),
          ...(p.data.attachments ? { attachments: storedAttachments(p.data.attachments) } : {}),
          revision: current.revision + 1,
        };
        this.#signatures.set(signature.id, signature);
        return applied(
          this.#emit(
            COMPOSE_ENTITIES.signature,
            user,
            signature.id,
            signature.revision,
            signature,
            command.id,
          ),
          signature,
        );
      }
      case COMPOSE_COMMANDS.deleteSignature: {
        const p = DeleteSignaturePayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const current = this.#signatures.get(p.data.id);
        if (!current) return reject('not_found', 'Signature not found');
        if (current.source === 'provider')
          return reject('bad_request', 'Imported signatures change at the provider');
        // Aliases that used it as their default lose it.
        for (const alias of this.#aliases.values()) {
          if (alias.defaultSignatureId !== current.id) continue;
          const next = { ...alias, defaultSignatureId: null, revision: alias.revision + 1 };
          this.#aliases.set(alias.id, next);
          this.#emit(
            COMPOSE_ENTITIES.sendAsAlias,
            { type: 'mailbox', id: next.mailboxId },
            next.id,
            next.revision,
            next,
            command.id,
          );
        }
        this.#signatures.delete(current.id);
        return applied(
          this.#emit(
            COMPOSE_ENTITIES.signature,
            user,
            current.id,
            current.revision + 1,
            undefined,
            command.id,
          ),
          { id: current.id },
        );
      }
      case COMPOSE_COMMANDS.createTemplate: {
        const p = CreateTemplatePayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        if (this.#templates.has(p.data.id)) return reject('conflict', 'Template id unavailable');
        const refused = unknownVariable(p.data.subject ?? '', p.data.body.html, p.data.body.text);
        if (refused) return refused;
        const template: Template = {
          id: p.data.id,
          userId: this.#host.userId,
          visibility: p.data.visibility ?? 'private',
          name: p.data.name.trim() || 'Template',
          subject: p.data.subject ?? '',
          doc: p.data.body.doc,
          html: p.data.body.html,
          attachments: storedAttachments(p.data.attachments ?? []),
          revision: 1,
        };
        this.#templates.set(template.id, template);
        return applied(
          this.#emit(
            COMPOSE_ENTITIES.template,
            this.#templateScope(template),
            template.id,
            1,
            template,
            command.id,
          ),
          template,
        );
      }
      case COMPOSE_COMMANDS.updateTemplate: {
        const p = UpdateTemplatePayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const current = this.#templates.get(p.data.id);
        if (!current) return reject('not_found', 'Template not found');
        if (current.userId !== this.#host.userId)
          return reject('forbidden', 'Only the author changes a shared template');
        if (p.data.subject !== undefined || p.data.body !== undefined) {
          const refused = unknownVariable(
            p.data.subject ?? current.subject,
            p.data.body?.html ?? current.html,
            p.data.body?.text ?? '',
          );
          if (refused) return refused;
        }
        // A visibility change moves the template between scopes: a delete in the old one, then
        // an upsert above the delete's revision in the new one.
        const moved = p.data.visibility !== undefined && p.data.visibility !== current.visibility;
        const template: Template = {
          ...current,
          ...(p.data.name !== undefined ? { name: p.data.name.trim() || current.name } : {}),
          ...(p.data.subject !== undefined ? { subject: p.data.subject } : {}),
          ...(p.data.body ? { doc: p.data.body.doc, html: p.data.body.html } : {}),
          ...(p.data.attachments ? { attachments: storedAttachments(p.data.attachments) } : {}),
          ...(p.data.visibility ? { visibility: p.data.visibility } : {}),
          revision: current.revision + (moved ? 2 : 1),
        };
        this.#templates.set(template.id, template);
        if (moved) {
          this.#emit(
            COMPOSE_ENTITIES.template,
            this.#templateScope(current),
            current.id,
            current.revision + 1,
            undefined,
            command.id,
          );
        }
        return applied(
          this.#emit(
            COMPOSE_ENTITIES.template,
            this.#templateScope(template),
            template.id,
            template.revision,
            template,
            command.id,
          ),
          template,
        );
      }
      case COMPOSE_COMMANDS.deleteTemplate: {
        const p = DeleteTemplatePayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const current = this.#templates.get(p.data.id);
        if (!current) return reject('not_found', 'Template not found');
        if (current.userId !== this.#host.userId)
          return reject('forbidden', 'Only the author changes a shared template');
        this.#templates.delete(current.id);
        return applied(
          this.#emit(
            COMPOSE_ENTITIES.template,
            this.#templateScope(current),
            current.id,
            current.revision + 1,
            undefined,
            command.id,
          ),
          { id: current.id },
        );
      }
      case COMPOSE_COMMANDS.createAlias: {
        const p = CreateAliasPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        if (this.#aliases.has(p.data.id)) return reject('conflict', 'Identity id unavailable');
        const mailbox = this.#host.mailboxes().find((box) => box.id === p.data.mailboxId);
        if (!mailbox) return reject('not_found', 'Mailbox not found');
        if (mailbox.provider && mailbox.provider !== 'imap')
          return reject('bad_request', 'This mailbox’s identities come from the provider');
        const address = p.data.address.trim();
        if (address.toLowerCase() === mailbox.address.toLowerCase())
          return reject('conflict', 'This is the mailbox’s own address');
        if (
          this.aliases.some(
            (alias) =>
              alias.mailboxId === mailbox.id &&
              alias.address.toLowerCase() === address.toLowerCase(),
          )
        )
          return reject('conflict', 'This address is already an identity');
        const alias: SendAsAlias = {
          id: p.data.id,
          mailboxId: p.data.mailboxId,
          address,
          displayName: p.data.displayName?.trim() || null,
          replyTo: p.data.replyTo?.trim() || null,
          isPrimary: false,
          isDefault: false,
          verified: false,
          source: 'user',
          defaultSignatureId: null,
          revision: 1,
        };
        this.#aliases.set(alias.id, alias);
        return applied(
          this.#emit(
            COMPOSE_ENTITIES.sendAsAlias,
            { type: 'mailbox', id: alias.mailboxId },
            alias.id,
            1,
            alias,
            command.id,
          ),
          alias,
        );
      }
      case COMPOSE_COMMANDS.updateAlias: {
        const p = UpdateAliasPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const current = this.#aliases.get(p.data.id);
        if (!current) return reject('not_found', 'Identity not found');
        if (
          current.source === 'provider' &&
          (p.data.displayName !== undefined || p.data.replyTo !== undefined)
        )
          return reject(
            'bad_request',
            'The name and reply-to of a provider alias change at the provider',
          );
        if (p.data.defaultSignatureId && !this.#signatures.has(p.data.defaultSignatureId))
          return reject('not_found', 'Signature not found');
        const alias: SendAsAlias = {
          ...current,
          ...(p.data.displayName !== undefined
            ? { displayName: p.data.displayName?.trim() || null }
            : {}),
          ...(p.data.replyTo !== undefined ? { replyTo: p.data.replyTo?.trim() || null } : {}),
          ...(p.data.defaultSignatureId !== undefined
            ? { defaultSignatureId: p.data.defaultSignatureId }
            : {}),
          revision: current.revision + 1,
        };
        this.#aliases.set(alias.id, alias);
        return applied(
          this.#emit(
            COMPOSE_ENTITIES.sendAsAlias,
            { type: 'mailbox', id: alias.mailboxId },
            alias.id,
            alias.revision,
            alias,
            command.id,
          ),
          alias,
        );
      }
      case COMPOSE_COMMANDS.deleteAlias: {
        const p = DeleteAliasPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const current = this.#aliases.get(p.data.id);
        if (!current) return reject('not_found', 'Identity not found');
        if (current.source === 'provider')
          return reject('bad_request', 'Provider aliases are removed at the provider');
        this.#aliases.delete(current.id);
        return applied(
          this.#emit(
            COMPOSE_ENTITIES.sendAsAlias,
            { type: 'mailbox', id: current.mailboxId },
            current.id,
            current.revision + 1,
            undefined,
            command.id,
          ),
          { id: current.id },
        );
      }
      case COMPOSE_COMMANDS.setContactHidden: {
        const p = SetContactHiddenPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const contact = this.#contacts.get(p.data.address);
        if (contact) contact.hidden = p.data.hidden;
        else if (p.data.hidden)
          this.#contacts.set(p.data.address, {
            address: p.data.address,
            name: null,
            sentCount: 0,
            receivedCount: 0,
            lastContactedAt: null,
            lastSentAt: null,
            lastReceivedAt: null,
            hidden: true,
          });
        return applied(undefined, { address: p.data.address, hidden: p.data.hidden });
      }
      case MAIL_COMMANDS.setAutoReply: {
        const p = SetAutoReplyPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const box = this.#accountMailbox(p.data.mailboxId, 'autoReplies');
        if ('error' in box) return reject(box.error.code, box.error.message, box.error.details);
        const saved: AutoReply = {
          ...p.data.autoReply,
          subject: box.mailbox.provider === 'gmail' ? p.data.autoReply.subject : null,
        };
        this.#autoReplies.set(box.mailbox.id, saved);
        const result: AutoReplyResponse = {
          autoReply: saved,
          supports: autoReplySupport(box.mailbox.provider),
        };
        return applied(undefined, result);
      }
      case COMPOSE_COMMANDS.saveContact: {
        const p = SaveContactPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const box = this.#accountMailbox(p.data.mailboxId, 'contactsWrite');
        if ('error' in box) return reject(box.error.code, box.error.message, box.error.details);
        const contacts =
          this.#providerContacts.get(box.mailbox.id) ?? new Map<string, ProviderContact>();
        this.#providerContacts.set(box.mailbox.id, contacts);
        if (p.data.contactId !== null && !contacts.has(p.data.contactId)) {
          return reject('not_found', 'Not found at the provider');
        }
        const id = p.data.contactId ?? `people/c${++this.#nextContact}`;
        const contact: ProviderContact = { ...p.data.contact, id };
        contacts.set(id, contact);
        for (const email of contact.emails) {
          const address = email.toLowerCase();
          const known = this.#contacts.get(address);
          if (known) {
            known.name = contact.name;
            known.saved = true;
          } else {
            this.#contacts.set(address, {
              address,
              name: contact.name,
              sentCount: 0,
              receivedCount: 0,
              lastContactedAt: null,
              lastSentAt: null,
              lastReceivedAt: null,
              hidden: false,
              saved: true,
            });
          }
        }
        const result: SaveContactResult = { contact };
        return applied(undefined, result);
      }
      default:
        return undefined;
    }
  }

  /** The caller's Google or Outlook mailbox with the capability, or the server's refusal. */
  #accountMailbox(
    mailboxId: Id<'mbx'>,
    capability: 'autoReplies' | 'contactsWrite',
  ):
    | { mailbox: ReturnType<IdentityHost['mailboxes']>[number] }
    | { error: { code: ErrorCode; message: string; details?: Record<string, unknown> } } {
    const mailbox = this.#host.mailboxes().find((box) => box.id === mailboxId);
    if (!mailbox) return { error: { code: 'not_found', message: 'Mailbox not found' } };
    if (mailbox.provider !== 'gmail' && mailbox.provider !== 'microsoft') {
      return {
        error: {
          code: 'capability_unavailable',
          message: 'This account has no such setting',
          details: { reason: 'unavailable' },
        },
      };
    }
    if (!mailbox[capability]) {
      return {
        error: {
          code: 'capability_unavailable',
          message: 'The account did not grant this',
          details: { reason: 'not_granted' },
        },
      };
    }
    return { mailbox };
  }

  // ---- Routes --------------------------------------------------------------------------------

  handle(method: string, url: URL, respond: Respond): TransportResponse | undefined {
    const account = /^\/v1\/mail\/mailboxes\/([^/]+)\/(auto-reply|contacts\/lookup)$/.exec(
      url.pathname,
    );
    if (method === 'GET' && account)
      return this.#accountRoute(account[1]!, account[2]!, url, respond);
    if (method !== 'GET' || url.pathname !== '/v1/mail/contacts/suggest') return undefined;
    const p = ContactSuggestQuery.safeParse(Object.fromEntries(url.searchParams));
    if (!p.success) return respond(400, { code: 'bad_request', message: 'Invalid query' });
    const q = p.data.q.trim().toLowerCase();
    const score = (contact: FakeContact) =>
      contact.sentCount > 0
        ? frecency(contact.sentCount, contact.lastSentAt)
        : frecency(contact.receivedCount, contact.lastReceivedAt);
    const suggestions = [...this.#contacts.values()]
      .filter(
        (contact) =>
          !contact.hidden &&
          (contact.sentCount + contact.receivedCount > 0 || contact.saved === true) &&
          (contact.address.includes(q) || (contact.name ?? '').toLowerCase().includes(q)),
      )
      .sort(
        (a, b) =>
          Number(b.sentCount > 0) - Number(a.sentCount > 0) ||
          score(b) - score(a) ||
          (b.lastContactedAt ?? '').localeCompare(a.lastContactedAt ?? '') ||
          a.address.localeCompare(b.address),
      )
      .slice(0, p.data.limit)
      .map(
        ({ hidden: _hidden, saved: _saved, lastSentAt: _s, lastReceivedAt: _r, ...suggestion }) =>
          suggestion,
      );
    const response: ContactSuggestResponse = { suggestions };
    return respond(200, response);
  }

  #accountRoute(mailboxId: string, kind: string, url: URL, respond: Respond): TransportResponse {
    const box = this.#accountMailbox(
      mailboxId as Id<'mbx'>,
      kind === 'auto-reply' ? 'autoReplies' : 'contactsWrite',
    );
    if ('error' in box) {
      const status = box.error.code === 'not_found' ? 404 : 422;
      return respond(status, box.error);
    }
    if (kind === 'auto-reply') {
      const response: AutoReplyResponse = {
        autoReply: this.#autoReplies.get(box.mailbox.id) ?? {
          enabled: false,
          subject: null,
          message: '',
          startAt: null,
          endAt: null,
          contactsOnly: false,
        },
        supports: autoReplySupport(box.mailbox.provider),
      };
      return respond(200, response);
    }
    const p = ContactLookupQuery.safeParse(Object.fromEntries(url.searchParams));
    if (!p.success) return respond(400, { code: 'bad_request', message: 'Invalid query' });
    const contacts = this.#providerContacts.get(box.mailbox.id)?.values() ?? [];
    const contact =
      [...contacts].find((c) => c.emails.some((email) => email.toLowerCase() === p.data.address)) ??
      null;
    const response: ContactLookupResponse = { contact };
    return respond(200, response);
  }
}

function autoReplySupport(provider: string | undefined): AutoReplyResponse['supports'] {
  const gmail = provider === 'gmail';
  return { subject: gmail, contactsOnly: true, openSchedule: gmail };
}
