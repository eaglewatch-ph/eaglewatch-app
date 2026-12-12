import type { Block } from "@/lib/guard-guide/guard-guide";
import type { Contact } from "@/lib/guard-guide/contacts";
import { previewQuery } from "@/lib/guard-guide/audience";
import { appLinkFallback, appLinkTag, canSeeAppLink, type GuideViewer } from "@/lib/guard-guide/app-links";
import type { GuardProfile } from "@/lib/guard-guide/template-engine";
import { AppLinkBlock } from "./blocks/AppLinkBlock";
import { CalloutBlock } from "./blocks/CalloutBlock";
import { Checklist } from "./blocks/Checklist";
import { ContactsBlock } from "./blocks/ContactsBlock";
import { LinkBlock } from "./blocks/LinkBlock";
import { QuoteBlock } from "./blocks/QuoteBlock";
import { RulesBlock } from "./blocks/RulesBlock";
import { StepsBlock } from "./blocks/StepsBlock";
import { TableBlock } from "./blocks/TableBlock";
import { TextBlock } from "./blocks/TextBlock";
import { TopicLinkBlock } from "./blocks/TopicLinkBlock";
import { TemplateCard } from "./TemplateCard";

/**
 * Checklist ticks are per device, per account, per section/block, and reset when the guide version changes. A tick saved
 * without an account (`anon`) is never read back as someone's, and A's ticks never reach B on a shared phone.
 */
export function checklistStorageKey(guideVersion: string, viewerId: string | undefined, sectionId: string, blockIndex: number): string {
  return `guard-guide:${guideVersion}:${viewerId ?? "anon"}:${sectionId}:${blockIndex}`;
}

function GuideBlock({
  block,
  sectionId,
  index,
  profile,
  viewer,
  viewerId,
  guideVersion,
  topicIds,
  topicHref,
  directory,
}: {
  block: Block;
  sectionId: string;
  index: number;
  profile: GuardProfile;
  viewer?: GuideViewer;
  viewerId?: string;
  guideVersion: string;
  topicIds: readonly string[];
  topicHref?: (sectionId: string) => string;
  directory?: readonly Contact[];
}) {
  switch (block.type) {
    case "text":
      return <TextBlock text={block.text} />;
    case "callout":
      return <CalloutBlock tone={block.tone} title={block.title} text={block.text} />;
    case "rules":
      return <RulesBlock title={block.title} numbered={block.numbered} items={block.items} />;
    case "steps":
      return <StepsBlock title={block.title} items={block.items} />;
    case "checklist":
      return (
        <Checklist storageKey={checklistStorageKey(guideVersion, viewerId, sectionId, index)} title={block.title} items={block.items} />
      );
    case "table":
      return <TableBlock title={block.title} columns={block.columns} rows={block.rows} />;
    case "template":
      return <TemplateCard template={block.template} profile={profile} viewerId={viewerId} guideVersion={guideVersion} directory={directory} />;
    case "contacts":
      return <ContactsBlock title={block.title} ids={block.ids} directory={directory} />;
    case "link":
      return <LinkBlock label={block.label} href={block.href} />;
    case "appLink":
      // Shown only when the viewer can open the destination; otherwise nothing (no viewer fails closed). The one
      // exception: a guard-role SIC reads the supervisor topics but cannot open the pages, so a muted line points them
      // at their Supervisor instead of leaving a step that says "use the button" with no button.
      if (canSeeAppLink(block.for, viewer)) {
        return <AppLinkBlock label={block.label} href={block.href} tag={appLinkTag(block.for, viewer)} note={block.note} />;
      }
      return appLinkFallback(block.for, viewer) ? (
        <p data-testid="guide-app-link-fallback" className="text-sm text-slate-600">
          Ask your Supervisor to file this in EagleWatch: {block.label}.
        </p>
      ) : null;
    case "topicLink": {
      // Only a topic this viewer can open (a guard never gets a link to a supervisor topic): the caller passes the ids of
      // the viewer's own topic list, so no guide content is needed here.
      if (!topicIds.includes(block.sectionId)) return null;
      return (
        <TopicLinkBlock
          label={block.label}
          sectionId={block.sectionId}
          query={previewQuery(!!viewer?.previewGuard)}
          href={topicHref?.(block.sectionId)}
        />
      );
    }
    case "quote":
      return <QuoteBlock text={block.text} lang={block.lang} />;
    default: {
      // Adding a Block type without a case here is a compile error.
      const unhandled: never = block;
      throw new Error(`Unhandled guide block: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * Renders a guide section's blocks top to bottom. Renders on the server (the online pages) and in the browser (the saved
 * copy), so it imports no guide content. `sectionId`, `guideVersion` and `viewerId` namespace the
 * checklist ticks. `topicIds` are the ids of the viewer's own topic list (a topic link shows only for those); `topicHref`
 * (browser only: a function cannot cross the server boundary) overrides where a topic link goes; `directory` is where contacts
 * and template recipients are looked up: the saved copy's own entries offline, the bundled CONTACTS from the online page (this file
 * imports no directory itself, so the public offline reader never carries it); without it none resolves. `profile` only reaches
 * template blocks. `viewerId` (the signed-in user) lets a template card keep that user's typed values as a draft on their own phone; without it none is kept. `viewer` decides which in-app
 * links show (appLink blocks); without it none do.
 */
export function GuideBlocks({
  sectionId,
  blocks,
  profile,
  viewer,
  viewerId,
  guideVersion,
  topicIds,
  topicHref,
  directory,
}: {
  sectionId: string;
  blocks: readonly Block[];
  profile: GuardProfile;
  viewer?: GuideViewer;
  viewerId?: string;
  guideVersion: string;
  topicIds: readonly string[];
  topicHref?: (sectionId: string) => string;
  directory?: readonly Contact[];
}) {
  return (
    <div className="flex flex-col gap-5">
      {blocks.map((block, i) => (
        <GuideBlock
          key={i}
          block={block}
          sectionId={sectionId}
          index={i}
          profile={profile}
          viewer={viewer}
          viewerId={viewerId}
          guideVersion={guideVersion}
          topicIds={topicIds}
          topicHref={topicHref}
          directory={directory}
        />
      ))}
    </div>
  );
}
