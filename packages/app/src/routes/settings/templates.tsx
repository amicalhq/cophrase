// SPDX-License-Identifier: AGPL-3.0-only

// Templates: a subject and body with variables filled in when a message starts from one
// (`{{recipient.first_name}}`, `{{recipient.name}}`, `{{sender.first_name}}`). The app saves them
// private; an installed extension may offer other choices in the editor (region
// `settings.template.editor`), and a template saved shared shows a badge. Unknown variables are
// shown and block saving; variables without a value at compose time are highlighted there and
// block sending.
import {
  COMPOSE_COMMANDS,
  TEMPLATE_VARIABLES,
  templateVariables,
  type Template,
} from '@cophrase/contracts';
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
import { IconPlus } from '@tabler/icons-react';
import { useId, useRef, useState } from 'react';
import { useSession } from '../../data.ts';
import { Region } from '../../extension/use.tsx';
import { RichBodyButton } from '../../compose/rich-body-button.tsx';
import { runCommand, useTemplates } from './identities-data.ts';
import { bodyToText, isPlainBody, textToBody } from './signatures-body.ts';
import { RowActions, useInlineEditor } from './signatures-ui.tsx';
import { userMessage } from '../../errors.ts';

const VARIABLE_LABELS: Record<(typeof TEMPLATE_VARIABLES)[number], string> = {
  'recipient.first_name': 'Recipient’s first name',
  'recipient.name': 'Recipient’s name',
  'sender.first_name': 'Your first name',
};

const failed = (what: string) => (error: unknown) =>
  toast.error(what, { description: userMessage(error) });

function TemplateEditor({ template, onDone }: { template: Template | null; onDone: () => void }) {
  const ids = useId();
  const [name, setName] = useState(template?.name ?? '');
  const [subject, setSubject] = useState(template?.subject ?? '');
  const [text, setText] = useState(template ? bodyToText(template.doc, template.html) : '');
  const saved = template?.visibility ?? 'private';
  const [visibility, setVisibility] = useState<Template['visibility']>(saved);
  const [busy, setBusy] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const { unknown } = templateVariables(`${subject}\n${text}`);

  const insert = (variable: string) => {
    const token = `{{${variable}}}`;
    const area = bodyRef.current;
    const start = area?.selectionStart ?? text.length;
    const end = area?.selectionEnd ?? text.length;
    setText(text.slice(0, start) + token + text.slice(end));
    requestAnimationFrame(() => {
      area?.focus();
      area?.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed || unknown.length > 0) return;
    setBusy(true);
    const fields = {
      name: trimmed,
      subject,
      body: textToBody(text),
      ...(visibility !== saved ? { visibility } : {}),
    };
    try {
      if (template) {
        await runCommand(COMPOSE_COMMANDS.updateTemplate, { id: template.id, ...fields });
      } else {
        await runCommand(COMPOSE_COMMANDS.createTemplate, { id: newId('tpl'), ...fields });
      }
      onDone();
    } catch (error) {
      failed('Couldn’t save the template')(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      data-testid="template-editor"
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
        data-testid="template-name"
        value={name}
        maxLength={120}
        placeholder="Thanks"
        onChange={(event) => setName(event.target.value)}
        required
        // The editor opens on a click; its first field takes focus.
        autoFocus
      />
      <label htmlFor={`${ids}-subject`} className="-mb-1.5 text-xs font-medium text-fg-secondary">
        Subject
      </label>
      <Input
        id={`${ids}-subject`}
        data-testid="template-subject"
        value={subject}
        maxLength={1000}
        placeholder="Optional"
        onChange={(event) => setSubject(event.target.value.replace(/[\r\n]+/g, ' '))}
      />
      <label htmlFor={`${ids}-body`} className="-mb-1.5 text-xs font-medium text-fg-secondary">
        Message
      </label>
      <Textarea
        id={`${ids}-body`}
        ref={bodyRef}
        data-testid="template-body"
        value={text}
        rows={6}
        onChange={(event) => setText(event.target.value)}
      />
      <div
        className="flex flex-wrap items-center gap-2"
        role="group"
        aria-label="Insert a variable"
      >
        <span className="text-xs text-fg-tertiary">Insert</span>
        {TEMPLATE_VARIABLES.map((variable) => (
          <Button
            key={variable}
            type="button"
            size="xs"
            variant="secondary"
            onClick={() => insert(variable)}
          >
            {VARIABLE_LABELS[variable]}
          </Button>
        ))}
      </div>
      {unknown.length > 0 ? (
        <p role="alert" data-testid="template-unknown" className="text-ui text-destructive">
          {unknown.length === 1 ? 'Unknown variable' : 'Unknown variables'}:{' '}
          {unknown.map((name) => `{{${name}}}`).join(', ')}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <div className="me-auto flex flex-wrap items-center gap-2">
          <Region
            name="settings.template.editor"
            template={template}
            visibility={visibility}
            setVisibility={setVisibility}
          />
        </div>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={busy || !name.trim() || unknown.length > 0}
          data-testid="template-save"
        >
          Save
        </Button>
      </div>
    </form>
  );
}

export function TemplatesSettingsPage() {
  const { templates, ready } = useTemplates();
  const session = useSession();
  const userId = session.data?.user.id;
  const { editing, open, close } = useInlineEditor<Template['id'] | 'new'>();
  const sorted = [...templates].sort((a, b) => a.name.localeCompare(b.name));

  return (
    <SettingsSection
      title="Your templates"
      description="Variables fill in from the recipient and your address. One without a value stays highlighted."
      action={
        <Button
          size="sm"
          variant="outline"
          data-testid="template-new"
          data-edit-target="new"
          disabled={editing === 'new'}
          onClick={() => open('new')}
        >
          <IconPlus aria-hidden />
          New template
        </Button>
      }
    >
      <Card>
        {editing === 'new' ? <TemplateEditor template={null} onDone={close} /> : null}
        {!ready ? (
          <SkeletonRows count={2} className="py-2" />
        ) : sorted.length === 0 && editing !== 'new' ? (
          <SettingsEmpty data-testid="templates-empty">No templates yet.</SettingsEmpty>
        ) : (
          sorted.map((template) => {
            if (editing === template.id) {
              return <TemplateEditor key={template.id} template={template} onDone={close} />;
            }
            const mine = template.userId === userId;
            const plain = isPlainBody(template.doc, template.html, { images: false });
            return (
              <SettingsListRow
                key={template.id}
                data-testid="template-row"
                data-template={template.id}
                title={
                  <>
                    <span className="truncate">{template.name}</span>
                    {template.visibility === 'organization' ? (
                      <Badge variant="secondary">Shared</Badge>
                    ) : null}
                  </>
                }
                meta={template.subject || bodyToText(template.doc, template.html) || 'Empty'}
              >
                {mine ? (
                  <>
                    {plain ? null : (
                      <RichBodyButton
                        kind="template"
                        data-testid="template-rich"
                        name={template.name}
                        doc={template.doc}
                        html={template.html}
                        attachments={template.attachments}
                        onSave={(body) =>
                          runCommand(COMPOSE_COMMANDS.updateTemplate, { id: template.id, body })
                        }
                      />
                    )}
                    <RowActions
                      name={template.name}
                      editTarget={template.id}
                      onEdit={plain ? () => open(template.id) : undefined}
                      removeLabel="Delete…"
                      remove={{
                        title: `Delete “${template.name}”?`,
                        description:
                          template.visibility === 'organization'
                            ? 'It is removed for everyone it is shared with.'
                            : 'Drafts already started from it are not changed.',
                        confirmLabel: 'Delete template',
                        onConfirm: () =>
                          runCommand(COMPOSE_COMMANDS.deleteTemplate, { id: template.id }).catch(
                            (error: unknown) => {
                              failed('Couldn’t delete the template')(error);
                              throw error;
                            },
                          ),
                      }}
                    />
                  </>
                ) : null}
              </SettingsListRow>
            );
          })
        )}
      </Card>
    </SettingsSection>
  );
}
