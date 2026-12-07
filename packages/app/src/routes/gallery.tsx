// SPDX-License-Identifier: AGPL-3.0-only

import {
  DARK_MODE_FIXTURES,
  fixtureFragment,
  type DarkModeFixture,
} from '@cophrase/sanitize/testing/dark-mode';
import { defaultTheme, DENSITY_NAMES, type DensityName, type ThemeMode } from '@cophrase/theme';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  AppHeader,
  AppShell,
  CardRow,
  CommandPalette,
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  SearchField,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SenderAvatar,
  BUNDLED_WALLPAPERS,
  ShortcutKeys,
  Switch,
  Notice,
  SidebarProvider,
  SkeletonRows,
  SyncStatusLine,
  Toggle,
  Avatar,
  AvatarFallback,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Kbd,
  Label,
  ListRow,
  ListRows,
  ScrollArea,
  Separator,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  Skeleton,
  Textarea,
  toast,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useTheme,
  bodyColors,
  BodyLookToggle,
  MessageBodyFrame,
} from '@cophrase/ui';
import {
  IconAlarm,
  IconArchive,
  IconArrowBackUp,
  IconCalendar,
  IconLayoutColumns,
  IconLayoutList,
  IconPencil,
  IconTag,
  IconClock,
  IconCloudOff,
  IconFileText,
  IconInbox,
  IconMoon,
  IconSearch,
  IconSend,
  IconSettings,
  IconStar,
  IconSun,
  IconTrash,
} from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';

/** Senders on several monogram tones, with and without a name. */
const GALLERY_SENDERS = [
  { email: 'ada@example.test', name: 'Ada Park' },
  { email: 'jonas@example.test', name: 'Jonas Weber' },
  { email: 'mo@example.test', name: 'Mo Okafor' },
  { email: 'priya@example.test', name: 'Priya Raman' },
  { email: 'li@example.test', name: 'Li Wei' },
  { email: 'sam@example.test', name: null },
  { email: 'accounts@example.test', name: 'Accounts' },
  { email: 'eve@example.test', name: 'Eve Martin' },
];

/** A stand-in logo drawn in the current color (no network in the gallery). */
const GALLERY_LOGO = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M4 4h16v4H8v4h10v4H8v4H4z"/></svg>',
)}`;

function Section({ name, title, children }: { name: string; title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3" data-testid={`gallery-section-${name}`}>
      <h2 className="text-xs font-medium tracking-wide text-fg-tertiary uppercase">{title}</h2>
      {children}
    </section>
  );
}

const rowActions = (
  <>
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="Archive"
      className="text-fg-tertiary hover:bg-hover hover:text-fg"
    >
      <IconArchive stroke={1.75} />
    </Button>
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="Snooze"
      className="text-fg-tertiary hover:bg-hover hover:text-fg"
    >
      <IconClock stroke={1.75} />
    </Button>
  </>
);

/** Density tokens as inline CSS variables, so each column previews one density. */
function densityStyle(density: DensityName): CSSProperties {
  const d = defaultTheme.density[density];
  return {
    '--cp-row-height': d.rowHeight,
    '--cp-sidebar-item-height': d.sidebarItemHeight,
    '--cp-control-height': d.controlHeight,
    '--cp-gutter': d.gutter,
    '--cp-stack-gap': d.stackGap,
  } as CSSProperties;
}

/** One synthetic email body as the reader shows it in this pane's mode, with its switch. */
function GalleryEmailBody({ fixture, mode }: { fixture: DarkModeFixture; mode: ThemeMode }) {
  const { theme } = useTheme();
  const options = useMemo(
    () => ({ colors: bodyColors(theme), imageSources: [], allowRemoteImages: false }),
    [theme],
  );
  const html = useMemo(() => fixtureFragment(fixture), [fixture]);
  const [original, setOriginal] = useState(false);
  const [canShowDark, setCanShowDark] = useState(false);
  return (
    <div className="flex flex-col gap-2" data-testid={`gallery-email-${fixture.id}`}>
      <div className="@container flex items-center gap-2">
        <span className="text-xs text-fg-tertiary">{fixture.title}</span>
        {canShowDark ? (
          <BodyLookToggle
            className="ms-auto"
            original={original}
            onClick={() => setOriginal((v) => !v)}
          />
        ) : null}
      </div>
      <MessageBodyFrame
        html={html}
        title={fixture.title}
        options={options}
        scheme={mode}
        original={original}
        onLookChange={(state) => setCanShowDark(state.canShowDark)}
      />
    </div>
  );
}

function GalleryPane({ mode }: { mode: ThemeMode }) {
  return (
    <div
      className={`${mode} flex min-w-0 flex-col gap-8 bg-background p-6 text-foreground`}
      data-testid={`gallery-${mode}`}
      data-mode={mode}
    >
      <div className="text-sm font-semibold text-fg">{mode === 'light' ? 'Light' : 'Dark'}</div>

      <Section name="shell" title="App shell">
        <div className="h-80 overflow-hidden rounded-lg border border-border">
          <AppShell
            className="min-h-0 h-full"
            sidebarCollapsible="none"
            account={{ name: 'Ada Park' }}
            sections={[
              {
                id: 'views',
                items: [
                  { id: 'inbox', label: 'Inbox', icon: IconInbox, active: true, badge: 12 },
                  { id: 'starred', label: 'Starred', icon: IconStar },
                  { id: 'later', label: 'Later', icon: IconClock, badge: 3 },
                ],
              },
              {
                id: 'destinations',
                label: 'Destinations',
                items: [
                  { id: 'sent', label: 'Sent', icon: IconSend },
                  { id: 'drafts', label: 'Drafts', icon: IconFileText },
                  { id: 'settings', label: 'Settings', icon: IconSettings },
                ],
              },
            ]}
          >
            <ListRows className="pt-2">
              <ListRow
                primary="Ada Park"
                subject="Quarterly plan"
                preview="Here is the draft we discussed…"
                time="9:41"
                unread
                actions={rowActions}
                onOpen={() => {}}
                openLabel="Open: Quarterly plan"
              />
              <ListRow
                primary="Jonas Weber"
                subject="Re: Offsite"
                preview="Works for me, let's book it"
                time="Tue"
                onOpen={() => {}}
                openLabel="Open: Offsite"
              />
            </ListRows>
          </AppShell>
        </div>
      </Section>

      <Section name="shell-inset" title="App shell, inset variant">
        <div className="h-80 overflow-hidden rounded-lg border border-border">
          <AppShell
            className="min-h-0 h-full"
            sidebarCollapsible="none"
            sidebarVariant="inset"
            account={{ name: 'Ada Park' }}
            sections={[
              {
                id: 'views',
                items: [
                  { id: 'inbox', label: 'Inbox', icon: IconInbox, active: true, badge: 12 },
                  { id: 'starred', label: 'Starred', icon: IconStar },
                  { id: 'later', label: 'Later', icon: IconClock, badge: 3 },
                ],
              },
              {
                id: 'destinations',
                label: 'Destinations',
                items: [
                  { id: 'sent', label: 'Sent', icon: IconSend },
                  { id: 'drafts', label: 'Drafts', icon: IconFileText },
                  { id: 'settings', label: 'Settings', icon: IconSettings },
                ],
              },
            ]}
          >
            <ListRows className="pt-2">
              <ListRow
                primary="Ada Park"
                subject="Quarterly plan"
                preview="Here is the draft we discussed…"
                time="9:41"
                unread
                actions={rowActions}
                onOpen={() => {}}
                openLabel="Open: Quarterly plan"
              />
              <ListRow
                primary="Jonas Weber"
                subject="Re: Offsite"
                preview="Works for me, let's book it"
                time="Tue"
                onOpen={() => {}}
                openLabel="Open: Offsite"
              />
            </ListRows>
          </AppShell>
        </div>
      </Section>

      <Section name="list-row" title="List row">
        <ListRows className="px-0">
          <ListRow
            primary="Ada Park"
            subject="Quarterly plan"
            preview="Here is the draft we discussed on Monday"
            time="9:41"
            unread
            actions={rowActions}
            onOpen={() => {}}
            openLabel="Open unread row"
          />
          <ListRow
            primary="Jonas Weber"
            subject="Re: Offsite"
            preview="Works for me, let's book it"
            time="Tue"
            actions={rowActions}
            onOpen={() => {}}
            openLabel="Open read row"
          />
          <ListRow
            primary="Mina Okafor"
            subject="Design review"
            preview="Notes from today's session"
            time="Oct 2"
            selected
            onOpen={() => {}}
            openLabel="Open selected row"
          />
          <ListRow
            primary="Lena Ortiz"
            subject="Contract renewal"
            preview="Can you sign by Friday?"
            time="Oct 1"
            unread
            selected
            onOpen={() => {}}
            openLabel="Open unread selected row"
          />
          <ListRow
            primary="You"
            primaryWidth="auto"
            subject="A note with an auto-width primary column"
            time="Sep 30"
            onOpen={() => {}}
          />
        </ListRows>
      </Section>

      <Section name="button" title="Button">
        <div className="flex flex-wrap items-center gap-2">
          <Button>Primary</Button>
          <Button variant="secondary">Secondary</Button>
          <Button variant="outline">Outline</Button>
          <Button variant="ghost">Ghost</Button>
          <Button variant="destructive">Delete</Button>
          <Button variant="link">Link</Button>
          <Button disabled>Disabled</Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="xs">Extra small</Button>
          <Button size="sm">Small</Button>
          <Button>Default</Button>
          <Button size="lg">Large</Button>
          <Button size="icon" variant="outline" aria-label="Search">
            <IconSearch />
          </Button>
          <Button size="icon-sm" variant="ghost" aria-label="Delete">
            <IconTrash />
          </Button>
          <Button size="icon-xs" variant="ghost" aria-label="Star">
            <IconStar />
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm">
            Send <Kbd>⌘↵</Kbd>
          </Button>
          <Button size="sm" variant="outline">
            <IconArrowBackUp data-icon="inline-start" /> Reply <Kbd>R</Kbd>
          </Button>
          <Button size="sm" variant="secondary">
            <IconAlarm data-icon="inline-start" /> Snooze <Kbd>H</Kbd>
          </Button>
          <Button size="sm" variant="ghost">
            <IconArchive data-icon="inline-start" /> Done <Kbd>E</Kbd>
          </Button>
        </div>
      </Section>

      <Section name="input" title="Input, select and textarea">
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor={`email-${mode}`}>Email</Label>
            <Input id={`email-${mode}`} placeholder="name@example.com" />
          </div>
          <Input placeholder="Disabled" disabled />
          <InputGroup>
            <InputGroupAddon>
              <IconSearch />
            </InputGroupAddon>
            <InputGroupInput placeholder="Search mail" />
          </InputGroup>
          <SearchField placeholder="Search" />
          <Input aria-invalid placeholder="Invalid value" defaultValue="not-an-email" />
          <div className="flex flex-wrap items-center gap-2">
            <Select
              defaultValue="30"
              items={{ '10': '10 seconds', '30': '30 seconds', '60': '1 minute' }}
            >
              <SelectTrigger aria-label="Undo send">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="10">10 seconds</SelectItem>
                <SelectItem value="30">30 seconds</SelectItem>
                <SelectItem value="60">1 minute</SelectItem>
              </SelectContent>
            </Select>
            <Select defaultValue="week" items={{ day: 'Day', week: 'Week', month: 'Month' }}>
              <SelectTrigger size="sm" aria-label="Calendar view">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="day">Day</SelectItem>
                <SelectItem value="week">Week</SelectItem>
                <SelectItem value="month">Month</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Textarea placeholder="Write something…" />
          <Textarea placeholder="Disabled" disabled />
        </div>
      </Section>

      <Section name="badge" title="Badge, avatar, kbd">
        <div className="flex flex-wrap items-center gap-2">
          <Badge>Accent</Badge>
          <Badge variant="secondary">12</Badge>
          <Badge variant="outline">
            <IconTag data-icon="inline-start" /> Outline
          </Badge>
          <Badge variant="success">Sent</Badge>
          <Badge variant="warning">Waiting</Badge>
          <Badge variant="destructive">Failed</Badge>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Avatar size="sm">
            <AvatarFallback>AP</AvatarFallback>
          </Avatar>
          <Avatar>
            <AvatarFallback>JW</AvatarFallback>
          </Avatar>
          <Avatar size="lg">
            <AvatarFallback>MO</AvatarFallback>
          </Avatar>
          <Separator orientation="vertical" className="mx-1 h-5" />
          <Kbd>⌘</Kbd>
          <Kbd>K</Kbd>
          <Kbd>Esc</Kbd>
          <ShortcutKeys shortcut={{ keys: [['G'], ['I']], label: 'G then I' }} />
        </div>
      </Section>

      <Section name="sender-avatar" title="Sender avatar">
        <div className="flex flex-col gap-3">
          {([16, 20, 28] as const).map((size) => (
            <div key={size} className="flex flex-wrap items-center gap-2" data-size={size}>
              <span className="w-10 text-xs text-fg-tertiary tabular-nums">{size} px</span>
              {GALLERY_SENDERS.map((sender) => (
                <SenderAvatar key={sender.email} size={size} {...sender} />
              ))}
              <SenderAvatar
                size={size}
                email="noor@example.test"
                name="Noor Haddad"
                image={{ kind: 'photo', src: BUNDLED_WALLPAPERS[0]!.thumb }}
              />
              <SenderAvatar
                size={size}
                email="news@shop.example.test"
                image={{ kind: 'logo', src: GALLERY_LOGO }}
              />
              <SenderAvatar
                size={size}
                email="news@shop.example.test"
                ring={{ color: null }}
                image={{ kind: 'logo', src: GALLERY_LOGO }}
              />
              <SenderAvatar
                size={size}
                email="gone@example.test"
                name="Image Missing"
                image={{ kind: 'photo', src: 'data:image/png;base64,' }}
              />
            </div>
          ))}
        </div>
      </Section>

      <Section name="toggle-group" title="Toggle, segmented control, switch">
        <div className="flex flex-wrap items-center gap-3">
          <ToggleGroup
            variant="outline"
            size="sm"
            spacing={0}
            defaultValue={['light']}
            aria-label="Mode"
          >
            <ToggleGroupItem value="light">
              <IconSun /> Light
            </ToggleGroupItem>
            <ToggleGroupItem value="dark">
              <IconMoon /> Dark
            </ToggleGroupItem>
          </ToggleGroup>
          <ToggleGroup variant="segmented" size="sm" defaultValue={['list']} aria-label="Layout">
            <ToggleGroupItem value="list" aria-label="Full view">
              <IconLayoutList />
            </ToggleGroupItem>
            <ToggleGroupItem value="split" aria-label="Split view">
              <IconLayoutColumns />
            </ToggleGroupItem>
          </ToggleGroup>
          <ToggleGroup variant="segmented" defaultValue={['week']} aria-label="Range">
            <ToggleGroupItem value="day">Day</ToggleGroupItem>
            <ToggleGroupItem value="week">Week</ToggleGroupItem>
            <ToggleGroupItem value="month">Month</ToggleGroupItem>
          </ToggleGroup>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Toggle aria-label="Star" size="sm" defaultPressed>
            <IconStar />
          </Toggle>
          <Toggle aria-label="Bold" size="sm" variant="outline">
            B
          </Toggle>
          <Separator orientation="vertical" className="h-5" />
          <Switch defaultChecked aria-label="On" />
          <Switch aria-label="Off" />
          <Switch size="sm" defaultChecked aria-label="Small on" />
          <Switch disabled aria-label="Disabled" />
        </div>
        <Separator />
      </Section>

      <Section name="header" title="Header">
        <SidebarProvider className="min-h-0 overflow-hidden rounded-lg border border-border">
          <div className="w-full">
            <AppHeader
              title="Inbox"
              actions={
                <Button variant="ghost" size="icon-sm" aria-label="Search">
                  <IconSearch />
                </Button>
              }
            />
          </div>
        </SidebarProvider>
      </Section>

      <Section name="states" title="States">
        <div className="grid gap-3">
          <div className="rounded-lg border border-border">
            <Notice className="py-8" title="No notes yet">
              Write one above to see it sync.
            </Notice>
          </div>
          <div className="rounded-lg border border-border">
            <Notice
              className="py-8"
              icon={<IconCloudOff stroke={1.5} />}
              title="Can’t reach the server"
            >
              Retrying in the background.
            </Notice>
          </div>
          <div className="rounded-lg border border-border py-1">
            <SkeletonRows count={3} />
          </div>
          <div className="flex flex-wrap gap-4 rounded-lg border border-border bg-sidebar p-1">
            <SyncStatusLine tone="ok" label="Synced" />
            <SyncStatusLine tone="ok" label="Syncing…" />
            <SyncStatusLine tone="muted" label="Reconnecting…" />
          </div>
        </div>
      </Section>

      <Section name="density" title="Density">
        <div className="grid gap-3 xl:grid-cols-3">
          {DENSITY_NAMES.map((density) => (
            <div
              key={density}
              className="rounded-lg border border-border py-1"
              style={densityStyle(density)}
              data-density={density}
            >
              <div className="px-gutter py-1 text-xs text-fg-tertiary capitalize">{density}</div>
              <ListRows>
                <ListRow primary="Ada Park" subject="Quarterly plan" time="9:41" unread />
                <ListRow primary="Jonas Weber" subject="Re: Offsite" time="Tue" />
              </ListRows>
            </div>
          ))}
        </div>
      </Section>

      <Section name="skeleton" title="Skeleton">
        <div className="flex items-center gap-3">
          <Skeleton className="size-8 rounded-full" />
          <div className="grid flex-1 gap-2">
            <Skeleton className="h-3 w-2/3" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        </div>
      </Section>

      <Section name="card" title="Card">
        <Card>
          <CardRow label="Undo send" description="How long a sent message waits before it leaves.">
            <Select defaultValue="10" items={{ '10': '10 seconds', '30': '30 seconds' }}>
              <SelectTrigger size="sm" aria-label="Undo send delay">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="10">10 seconds</SelectItem>
                <SelectItem value="30">30 seconds</SelectItem>
              </SelectContent>
            </Select>
          </CardRow>
          <CardRow
            label="Mark as read when opened"
            description="After about a second in split view."
          >
            <Switch defaultChecked aria-label="Mark as read when opened" />
          </CardRow>
          <CardRow label="Show sender avatars">
            <Switch aria-label="Show sender avatars" />
          </CardRow>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Check-in times</CardTitle>
            <CardDescription>New mail waits until the next check-in.</CardDescription>
          </CardHeader>
          <CardContent className="text-fg-secondary">9:00 and 18:00 on weekdays.</CardContent>
          <CardFooter className="justify-end gap-2">
            <Button variant="ghost" size="sm">
              Cancel
            </Button>
            <Button size="sm">Save</Button>
          </CardFooter>
        </Card>
      </Section>

      <Section name="command" title="Command">
        <Command className="rounded-lg ring-1 ring-border">
          <CommandInput placeholder="Type a command or search…" />
          <CommandList>
            <CommandEmpty>No results.</CommandEmpty>
            <CommandGroup heading="Actions">
              <CommandItem>
                <IconPencil /> Compose
                <CommandShortcut>
                  <Kbd>C</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem>
                <IconArchive /> Archive
                <CommandShortcut>
                  <Kbd>E</Kbd>
                </CommandShortcut>
              </CommandItem>
            </CommandGroup>
            <CommandGroup heading="Go to">
              <CommandItem>
                <IconInbox /> Inbox
                <CommandShortcut>
                  <ShortcutKeys shortcut={{ keys: [['G'], ['I']], label: 'G then I' }} />
                </CommandShortcut>
              </CommandItem>
              <CommandItem>
                <IconCalendar /> Calendar
              </CommandItem>
            </CommandGroup>
          </CommandList>
        </Command>
      </Section>

      <Section name="scroll-area" title="Scroll area">
        <ScrollArea className="h-32 rounded-lg border border-border">
          <div className="p-3 text-sm">
            {Array.from({ length: 12 }, (_, i) => (
              <div key={i} className="py-1 text-fg-secondary">
                Label {i + 1}
              </div>
            ))}
          </div>
        </ScrollArea>
      </Section>

      <Section name="email-body" title="Email body">
        <div className="flex flex-col gap-6">
          {DARK_MODE_FIXTURES.map((fixture) => (
            <GalleryEmailBody key={fixture.id} fixture={fixture} mode={mode} />
          ))}
        </div>
      </Section>

      <Section name="overlays" title="Overlays (open in the page mode)">
        <Overlays />
      </Section>
    </div>
  );
}

const PALETTE_ITEMS = [
  {
    id: 'compose',
    label: 'Compose',
    group: 'Actions',
    icon: <IconPencil />,
    shortcut: { keys: [['C']], label: 'C' },
  },
  {
    id: 'archive',
    label: 'Archive',
    group: 'Actions',
    icon: <IconArchive />,
    shortcut: { keys: [['E']], label: 'E' },
  },
  {
    id: 'snooze',
    label: 'Snooze',
    group: 'Actions',
    icon: <IconClock />,
    detail: 'until tomorrow',
    shortcut: { keys: [['H']], label: 'H' },
  },
  {
    id: 'inbox',
    label: 'Inbox',
    group: 'Go to',
    icon: <IconInbox />,
    shortcut: { keys: [['G'], ['I']], label: 'G then I' },
  },
  { id: 'calendar', label: 'Calendar', group: 'Go to', icon: <IconCalendar /> },
  { id: 'settings', label: 'Settings', group: 'Go to', icon: <IconSettings /> },
  { id: 'dark', label: 'Dark theme', group: 'Appearance', icon: <IconMoon />, checked: true },
];

function Overlays() {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [query, setQuery] = useState('');
  const items = PALETTE_ITEMS.filter((item) =>
    item.label.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Tooltip>
        <TooltipTrigger render={<Button variant="outline" size="sm" />}>Tooltip</TooltipTrigger>
        <TooltipContent>
          Archive <Kbd>E</Kbd>
        </TooltipContent>
      </Tooltip>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" size="sm" />}>
          Menu
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-56">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Thread</DropdownMenuLabel>
            <DropdownMenuItem>
              <IconArrowBackUp /> Reply <DropdownMenuShortcut>R</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem>
              <IconArchive /> Archive <DropdownMenuShortcut>E</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <IconClock /> Snooze
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuItem>Later today</DropdownMenuItem>
                <DropdownMenuItem>Tomorrow</DropdownMenuItem>
                <DropdownMenuItem>Next week</DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuCheckboxItem defaultChecked>Show snippets</DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive">
            <IconTrash /> Delete <DropdownMenuShortcut>#</DropdownMenuShortcut>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog>
        <DialogTrigger render={<Button variant="outline" size="sm" />}>Dialog</DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename label</DialogTitle>
            <DialogDescription>Mail keeps the label under its new name.</DialogDescription>
          </DialogHeader>
          <Input defaultValue="Receipts" aria-label="Label name" />
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" size="sm" />}>Cancel</DialogClose>
            <DialogClose render={<Button size="sm" />}>
              Save <Kbd>⌘↵</Kbd>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog>
        <AlertDialogTrigger render={<Button variant="outline" size="sm" />}>
          Alert dialog
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this note?</AlertDialogTitle>
            <AlertDialogDescription>
              It is removed for everyone in the organization.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm" variant="ghost">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction size="sm" variant="destructive">
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Sheet>
        <SheetTrigger render={<Button variant="outline" size="sm" />}>Sheet</SheetTrigger>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Details</SheetTitle>
            <SheetDescription>A side panel for secondary content.</SheetDescription>
          </SheetHeader>
        </SheetContent>
      </Sheet>
      <Button variant="outline" size="sm" onClick={() => setPaletteOpen(true)}>
        Palette <Kbd>⌘K</Kbd>
      </Button>
      <Button
        variant="outline"
        size="sm"
        onClick={() =>
          toast('Thread archived', {
            description: 'Moved to Done',
            action: { label: 'Undo', onClick: () => {} },
          })
        }
      >
        Toast
      </Button>
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        query={query}
        onQueryChange={setQuery}
        items={items}
        onSelect={() => setPaletteOpen(false)}
      />
    </div>
  );
}

export function GalleryPage() {
  const { preference, setPreference } = useTheme();
  return (
    <div className="min-h-svh bg-background">
      <header className="sticky top-0 z-20 flex h-12 items-center gap-3 border-b border-border bg-background px-6">
        <h1 className="text-sm font-semibold">Component gallery</h1>
        <Link to="/" className="text-sm text-fg-tertiary hover:text-fg">
          Back to app
        </Link>
        <ToggleGroup
          className="ms-auto"
          aria-label="Page mode"
          variant="outline"
          size="sm"
          spacing={0}
          value={[preference]}
          onValueChange={(value: string[]) => {
            const next = value[0];
            if (next === 'light' || next === 'dark' || next === 'system') setPreference(next);
          }}
        >
          <ToggleGroupItem value="light" className="px-2.5">
            Light
          </ToggleGroupItem>
          <ToggleGroupItem value="dark" className="px-2.5">
            Dark
          </ToggleGroupItem>
          <ToggleGroupItem value="system" className="px-2.5">
            System
          </ToggleGroupItem>
        </ToggleGroup>
      </header>
      <div className="grid grid-cols-1 lg:grid-cols-2">
        <GalleryPane mode="light" />
        <GalleryPane mode="dark" />
      </div>
    </div>
  );
}
