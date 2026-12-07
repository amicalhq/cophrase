// SPDX-License-Identifier: AGPL-3.0-only

// "Add to contacts" / "Edit contact" for a message's sender, in the mailbox's own account at the
// provider (Google contacts, Outlook contacts). The reader asks the provider whether the address
// is a contact (`GET /v1/mail/mailboxes/:id/contacts/lookup`) and saves through
// `mail.contact.save`. Only for the account's owner; a grant without the contacts write scope
// offers the reconnect path instead; IMAP accounts show nothing.
import {
  COMPOSE_COMMANDS,
  CONTACT_PHONE_TYPES,
  ContactLookupResponse,
  SaveContactResult,
  type ContactFields,
  type ContactPhoneType,
  type Mailbox,
  type ProviderContact,
} from '@cophrase/contracts';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  toast,
} from '@cophrase/ui';
import { IconAddressBook, IconUserEdit } from '@tabler/icons-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { useSession } from '../data.ts';
import { reasonOf, refusalError, userMessage } from '../errors.ts';
import { allowChanges } from '../mail/allow-changes.ts';
import { apiFor } from '../workspace/set.ts';

const PHONE_LABELS: Record<ContactPhoneType, string> = {
  mobile: 'Mobile',
  work: 'Work',
  home: 'Home',
  other: 'Other',
};

function lookupKey(mailboxId: string, address: string) {
  return ['provider-contact', mailboxId, address] as const;
}

function apiOf(mailbox: Mailbox) {
  return apiFor(mailbox.organizationId);
}

/** Whether the reader offers contact saving for this mailbox at all. */
function useContactsOffered(mailbox: Mailbox | undefined): boolean {
  const selfId = useSession().data?.user.id;
  if (!mailbox || mailbox.provider === 'imap' || mailbox.status === 'removing') return false;
  return mailbox.ownerUserId === undefined || mailbox.ownerUserId === selfId;
}

export function SenderContact({
  mailbox,
  sender,
}: {
  mailbox: Mailbox | undefined;
  sender: { name?: string | undefined; email: string } | null | undefined;
}) {
  const offered = useContactsOffered(mailbox);
  const address = sender?.email.trim().toLowerCase() ?? '';
  const granted = mailbox?.capabilities.contactsWrite === true;
  const lookup = useQuery({
    queryKey: lookupKey(mailbox?.id ?? '', address),
    queryFn: () =>
      apiOf(mailbox!).request(
        ContactLookupResponse,
        'GET',
        `/v1/mail/mailboxes/${mailbox!.id}/contacts/lookup?address=${encodeURIComponent(address)}`,
      ),
    enabled: offered && granted && address !== '',
    retry: false,
    staleTime: 5 * 60_000,
  });
  const [editing, setEditing] = useState(false);
  const [reconnect, setReconnect] = useState(false);
  if (!offered || !mailbox || !sender || address === '') return null;
  const notGranted =
    !granted ||
    (lookup.error !== null &&
      (reasonOf(lookup.error) === 'not_granted' ||
        reasonOf(lookup.error) === 'reconnect_required'));
  if (!notGranted && !lookup.data) return null;
  const contact = lookup.data?.contact ?? null;
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        data-testid={contact ? 'edit-contact' : 'add-contact'}
        onClick={() => (notGranted ? setReconnect(true) : setEditing(true))}
      >
        {contact ? <IconUserEdit stroke={1.75} /> : <IconAddressBook stroke={1.75} />}
        {contact ? 'Edit contact' : 'Add to contacts'}
      </Button>
      {editing ? (
        <ContactDialog
          mailbox={mailbox}
          sender={sender}
          contact={contact}
          onClose={() => setEditing(false)}
          onNotGranted={() => {
            setEditing(false);
            setReconnect(true);
          }}
        />
      ) : null}
      <AlertDialog open={reconnect} onOpenChange={setReconnect}>
        <AlertDialogContent data-testid="contact-reconnect-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Allow saving contacts?</AlertDialogTitle>
            <AlertDialogDescription>
              Reconnect {mailbox.address} and allow CoPhrase to manage its contacts.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              onClick={() => {
                setReconnect(false);
                void allowChanges(mailbox).catch(() =>
                  toast.error('Couldn’t start sign-in. Try again.'),
                );
              }}
            >
              Reconnect
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor: string;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={htmlFor} className="text-xs text-fg-secondary">
        {label}
      </Label>
      {children}
    </div>
  );
}

function ContactDialog({
  mailbox,
  sender,
  contact,
  onClose,
  onNotGranted,
}: {
  mailbox: Mailbox;
  sender: { name?: string | undefined; email: string };
  contact: ProviderContact | null;
  onClose: () => void;
  onNotGranted: () => void;
}) {
  const ids = useId();
  const queryClient = useQueryClient();
  const firstPhone = contact?.phones[0];
  const [name, setName] = useState(contact?.name ?? sender.name ?? '');
  const [emails, setEmails] = useState((contact?.emails ?? [sender.email]).join('\n'));
  const [phone, setPhone] = useState(firstPhone?.number ?? '');
  const [phoneType, setPhoneType] = useState<ContactPhoneType>(firstPhone?.type ?? 'mobile');
  const [company, setCompany] = useState(contact?.company ?? '');
  const [note, setNote] = useState(contact?.note ?? '');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (event: { preventDefault(): void }) => {
    event.preventDefault();
    const addresses = [
      ...new Set(
        emails
          .split(/[\n,]/)
          .map((value) => value.trim())
          .filter(Boolean),
      ),
    ];
    if (addresses.length === 0) {
      setError('Add at least one email address.');
      return;
    }
    // The editor shows one phone; the contact's other numbers are kept as they are.
    const otherPhones = contact?.phones.slice(1) ?? [];
    const fields: ContactFields = {
      name: name.trim() || null,
      emails: addresses,
      phones: phone.trim()
        ? [{ number: phone.trim(), type: phoneType }, ...otherPhones]
        : otherPhones,
      company: company.trim() || null,
      note: note.trim() || null,
    };
    setPending(true);
    setError(null);
    try {
      const response = await apiOf(mailbox).commands.send({
        type: COMPOSE_COMMANDS.saveContact,
        payload: { mailboxId: mailbox.id, contactId: contact?.id ?? null, contact: fields },
      });
      if (response.status === 'rejected') throw refusalError(response.error);
      const saved = SaveContactResult.parse(response.result).contact;
      for (const address of saved.emails) {
        queryClient.setQueryData(lookupKey(mailbox.id, address.toLowerCase()), {
          contact: saved,
        });
      }
      toast.success(
        contact ? 'Contact saved' : `Added ${saved.name ?? saved.emails[0]} to contacts`,
      );
      onClose();
    } catch (caught) {
      const reason = reasonOf(caught);
      if (reason === 'not_granted' || reason === 'reconnect_required') onNotGranted();
      else setError(userMessage(caught));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="contact-dialog">
        <form className="grid gap-4" onSubmit={(event) => void save(event)}>
          <DialogHeader>
            <DialogTitle>{contact ? 'Edit contact' : 'Add to contacts'}</DialogTitle>
            <DialogDescription>
              Saved in the contacts of {mailbox.address}
              {mailbox.provider === 'gmail' ? ' at Google' : ' in Outlook'}.
            </DialogDescription>
          </DialogHeader>
          <Field label="Name" htmlFor={`${ids}-name`}>
            <Input
              id={`${ids}-name`}
              data-testid="contact-name"
              maxLength={200}
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </Field>
          <Field label="Email addresses (one per line)" htmlFor={`${ids}-emails`}>
            <Textarea
              id={`${ids}-emails`}
              data-testid="contact-emails"
              rows={2}
              value={emails}
              onChange={(event) => setEmails(event.currentTarget.value)}
            />
          </Field>
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <Field label="Phone" htmlFor={`${ids}-phone`}>
                <Input
                  id={`${ids}-phone`}
                  data-testid="contact-phone"
                  type="tel"
                  maxLength={64}
                  value={phone}
                  onChange={(event) => setPhone(event.currentTarget.value)}
                />
              </Field>
            </div>
            <Field label="Type" htmlFor={`${ids}-phone-type`}>
              <Select
                value={phoneType}
                onValueChange={(value) => setPhoneType(value as ContactPhoneType)}
              >
                <SelectTrigger id={`${ids}-phone-type`} aria-label="Phone type">
                  <SelectValue>{PHONE_LABELS[phoneType]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {CONTACT_PHONE_TYPES.map((type) => (
                    <SelectItem key={type} value={type}>
                      {PHONE_LABELS[type]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <Field label="Company" htmlFor={`${ids}-company`}>
            <Input
              id={`${ids}-company`}
              data-testid="contact-company"
              maxLength={200}
              value={company}
              onChange={(event) => setCompany(event.currentTarget.value)}
            />
          </Field>
          <Field label="Note" htmlFor={`${ids}-note`}>
            <Textarea
              id={`${ids}-note`}
              data-testid="contact-note"
              rows={3}
              maxLength={2000}
              value={note}
              onChange={(event) => setNote(event.currentTarget.value)}
            />
          </Field>
          {error ? (
            <p role="alert" className="text-ui text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending} data-testid="contact-save">
              {pending ? 'Saving…' : 'Save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
