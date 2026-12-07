// SPDX-License-Identifier: AGPL-3.0-only

// Signatures: the user's own (text with inline images, owned blobs sent as `cid:` parts) and
// the ones imported read-only from the provider (Gmail send-as), which change in Gmail. Which
// signature an identity uses by default is set on the Identities screen.
import { COMPOSE_COMMANDS, type DraftAttachment, type Signature } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import {
  Badge,
  Button,
  Card,
  Input,
  SettingsEmpty,
  SettingsListRow,
  SettingsSection,
  SkeletonRows,
  Textarea,
  toast,
} from '@cophrase/ui';
import { IconPhoto, IconPlus, IconSignature, IconX } from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { useId, useRef, useState } from 'react';
import { RichBodyButton } from '../../compose/rich-body-button.tsx';
import { runCommand, uploadFile, useSignatures } from './identities-data.ts';
import { bodyToText, isPlainBody, textToBody } from './signatures-body.ts';
import { RowActions, useInlineEditor } from './signatures-ui.tsx';
import { userMessage, UserFacingError } from '../../errors.ts';

/** At most this many images per signature (the server allows 20). */
const MAX_IMAGES = 5;

const failed = (what: string) => (error: unknown) =>
  toast.error(what, { description: userMessage(error) });

function SignatureEditor({
  signature,
  onDone,
}: {
  signature: Signature | null;
  onDone: () => void;
}) {
  const ids = useId();
  const [name, setName] = useState(signature?.name ?? '');
  const [text, setText] = useState(signature ? bodyToText(signature.doc, signature.html) : '');
  const [images, setImages] = useState<DraftAttachment[]>(() => signature?.attachments ?? []);
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const addImage = async (file: File) => {
    setBusy(true);
    try {
      const blob = await uploadFile(file);
      if (!blob.inlineImage) throw new UserFacingError('Use a PNG, JPEG, GIF or WebP image.');
      setImages((list) => [
        ...list,
        {
          blobId: blob.blobId,
          filename: file.name || 'image',
          mimeType: blob.mimeType,
          size: blob.size,
          inline: true,
          contentId: `${blob.blobId}@signature`,
        },
      ]);
    } catch (error) {
      failed('Couldn’t add the image')(error);
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    const body = textToBody(text, images);
    try {
      if (signature) {
        await runCommand(COMPOSE_COMMANDS.updateSignature, {
          id: signature.id,
          name: trimmed,
          body,
          attachments: images,
        });
      } else {
        await runCommand(COMPOSE_COMMANDS.createSignature, {
          id: newId('sig'),
          name: trimmed,
          body,
          attachments: images,
        });
      }
      onDone();
    } catch (error) {
      failed('Couldn’t save the signature')(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      data-testid="signature-editor"
      data-slot="card-row"
      className="flex flex-col gap-3 px-(--card-spacing) py-4 not-last:border-b not-last:border-border"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label htmlFor={`${ids}-name`} className="-mb-1.5 text-xs font-medium text-fg-secondary">
        Name
      </label>
      <Input
        id={`${ids}-name`}
        data-testid="signature-name"
        value={name}
        maxLength={120}
        placeholder="Work"
        onChange={(event) => setName(event.target.value)}
        required
        // The editor opens on a click; its first field takes focus.
        autoFocus
      />
      <label htmlFor={`${ids}-text`} className="-mb-1.5 text-xs font-medium text-fg-secondary">
        Signature
      </label>
      <Textarea
        id={`${ids}-text`}
        data-testid="signature-text"
        value={text}
        rows={5}
        placeholder={'Sam Rivera\nNorthwind Studio'}
        onChange={(event) => setText(event.target.value)}
      />
      {images.length > 0 ? (
        <ul className="flex flex-wrap gap-2" aria-label="Images">
          {images.map((image) => (
            <li key={image.blobId}>
              <Badge variant="secondary" className="gap-1">
                <IconPhoto aria-hidden className="size-3.5" />
                {image.filename}
                <button
                  type="button"
                  aria-label={`Remove ${image.filename}`}
                  className="rounded-sm hover:text-fg"
                  onClick={() =>
                    setImages((list) => list.filter((entry) => entry.blobId !== image.blobId))
                  }
                >
                  <IconX aria-hidden className="size-3" />
                </button>
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
      <input
        ref={fileInput}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void addImage(file);
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="me-auto"
          disabled={busy || images.length >= MAX_IMAGES}
          onClick={() => fileInput.current?.click()}
        >
          <IconPhoto aria-hidden />
          Add image
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={busy || !name.trim()}
          data-testid="signature-save"
        >
          Save
        </Button>
      </div>
    </form>
  );
}

function SignatureRow({ signature, onEdit }: { signature: Signature; onEdit: () => void }) {
  const preview = bodyToText(signature.doc, signature.html).split('\n').filter(Boolean)[0] ?? '';
  const imported = signature.source === 'provider';
  const editable = isPlainBody(signature.doc, signature.html, { images: true });
  const images = signature.attachments.length;
  return (
    <SettingsListRow
      data-testid="signature-row"
      data-signature={signature.id}
      title={<span className="truncate">{signature.name}</span>}
      meta={[
        preview || 'Empty',
        images === 1 ? '1 image' : images > 1 ? `${images} images` : null,
        imported ? 'From your provider, edit it in Gmail' : null,
      ]
        .filter(Boolean)
        .join(' · ')}
    >
      {imported ? null : (
        <>
          {editable ? null : (
            <RichBodyButton
              kind="signature"
              data-testid="signature-rich"
              name={signature.name}
              doc={signature.doc}
              html={signature.html}
              attachments={signature.attachments}
              onSave={(body) =>
                runCommand(COMPOSE_COMMANDS.updateSignature, { id: signature.id, body })
              }
            />
          )}
          <RowActions
            name={signature.name}
            editTarget={signature.id}
            onEdit={editable ? onEdit : undefined}
            removeLabel="Delete…"
            remove={{
              title: `Delete “${signature.name}”?`,
              description: 'Addresses that use it as their default will have no signature.',
              confirmLabel: 'Delete signature',
              onConfirm: () =>
                runCommand(COMPOSE_COMMANDS.deleteSignature, { id: signature.id }).catch(
                  (error: unknown) => {
                    failed('Couldn’t delete the signature')(error);
                    throw error;
                  },
                ),
            }}
          />
        </>
      )}
    </SettingsListRow>
  );
}

export function SignaturesSettingsPage() {
  const { signatures, ready } = useSignatures();
  /** The signature being edited; `new` while creating one. */
  const { editing, open, close } = useInlineEditor<Signature['id'] | 'new'>();
  const sorted = [...signatures].sort(
    (a, b) =>
      Number(a.source === 'provider') - Number(b.source === 'provider') ||
      a.name.localeCompare(b.name),
  );

  return (
    <SettingsSection
      title="Your signatures"
      description={
        <>
          Each address’s default is set in{' '}
          <Link
            to="/settings/identities"
            className="text-fg-secondary underline underline-offset-2 hover:text-fg"
          >
            Identities
          </Link>
          . The composer can switch or remove it.
        </>
      }
      action={
        <Button
          size="sm"
          variant="outline"
          data-testid="signature-new"
          data-edit-target="new"
          disabled={editing === 'new'}
          onClick={() => open('new')}
        >
          <IconPlus aria-hidden />
          New signature
        </Button>
      }
    >
      <Card>
        {editing === 'new' ? <SignatureEditor signature={null} onDone={close} /> : null}
        {!ready ? (
          <SkeletonRows count={2} className="py-2" />
        ) : sorted.length === 0 && editing !== 'new' ? (
          <SettingsEmpty
            data-testid="signatures-empty"
            icon={<IconSignature stroke={1.5} />}
            title="No signatures yet"
            action={
              <Button
                size="sm"
                variant="outline"
                data-testid="signature-new-empty"
                onClick={() => open('new')}
              >
                <IconPlus aria-hidden />
                New signature
              </Button>
            }
          >
            Add one to sign off your messages automatically.
          </SettingsEmpty>
        ) : (
          sorted.map((signature) =>
            editing === signature.id ? (
              <SignatureEditor key={signature.id} signature={signature} onDone={close} />
            ) : (
              <SignatureRow
                key={signature.id}
                signature={signature}
                onEdit={() => open(signature.id)}
              />
            ),
          )
        )}
      </Card>
    </SettingsSection>
  );
}
