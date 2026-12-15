export interface Team {
  id: string;
  user_id: string;
  name: string;
  season: string;
  sport: string;
  age_group: string;
  organization: string | null;
  season_start: string | null;
  season_end: string | null;
  mojo_code: string | null;
  snack_signup_url: string | null;
  snack_signup_enabled: boolean;
  snack_slots_per_game: number;
  assistant_coach_parent_ids?: string[];
  created_at: string;
}

export interface Player {
  id: string;
  user_id: string;
  first_name: string;
  last_name: string;
  date_of_birth: string | null;
  grade: string | null;
  shirt_size: string | null;
  gender: string | null;
  weight: number | null;
  external_id: string | null;
  street: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  notes: string | null;
  created_at: string;
}

export interface PlayerWithParents extends Player {
  player_parents: Array<{
    relationship: string;
    parents: Pick<Parent, "id" | "first_name" | "last_name" | "email" | "phone">;
  }>;
  roster: Array<{
    team_id: string;
    teams: Pick<Team, "id" | "name">;
  }>;
}

// ── Player rankings (coach's private favorites tracker) ─────────────────────
// Five equally-weighted qualities, each rated 1–10. Keys match the columns on
// player_ratings; an unrated player is treated as a neutral 5 across the board.
export const RATING_CATEGORIES = [
  { key: "good_person",  label: "Good person",  help: "How good of a person they are" },
  { key: "coachable",    label: "Coachable",    help: "How coachable they are" },
  { key: "personality",  label: "Personality",  help: "Overall personality" },
  { key: "teammate",     label: "Teammate",     help: "How good of a teammate they are" },
  { key: "hard_working", label: "Hard working", help: "How hard-working they are" },
] as const;

export type RatingKey = (typeof RATING_CATEGORIES)[number]["key"];
export type RatingValues = Record<RatingKey, number>;
export const RATING_DEFAULT = 5;

export interface PlayerRating extends RatingValues {
  player_id: string;
}

// The lean per-player shape the Ranking tab renders (identity + what it filters
// on: age from date_of_birth, sport from the teams the player is rostered to).
export interface RankPlayer {
  id: string;
  first_name: string;
  last_name: string;
  date_of_birth: string | null;
  photo: string | null;
  teams: { name: string; sport: string }[];
}

export interface Parent {
  id: string;
  user_id: string;
  first_name: string;
  last_name: string;
  email: string;
  phone: string | null;
  created_at: string;
}

export interface PlayerParent {
  player_id: string;
  parent_id: string;
  user_id: string;
  relationship: string;
}

export interface PlayerPhoto {
  id: string;
  user_id: string;
  player_id: string;
  team_id: string | null;
  storage_path: string;
  public_url: string;
  back_storage_path: string | null;
  back_public_url: string | null;
  team_name: string | null;
  season: string | null;
  is_primary: boolean;
  card_design: CardDesign | null;
  // Shared id across a group card's per-player rows (null = single-player card).
  card_group_id?: string | null;
  created_at: string;
}

// Which sport a card is styled for — drives backgrounds, the position options,
// the two sport-flavored questionnaire fields, and the "plays like" match. See
// app/_components/cardgen/sports.ts. Absent = basketball (the original default).
export type CardSport = "basketball" | "football";

// A hand-drawn signature placed on the front. Position is stored as fractions
// of the stage so it scales across screen sizes (same convention as transform).
export interface CardSignature {
  url: string;
  x: number;
  y: number;
  scale: number;
  rotation?: number;
  // Vector strokes (points normalized so x=1 = the signature width) kept so the
  // color/thickness can be changed later without redrawing. Absent on signatures
  // drawn before this was added — those can only be redrawn.
  strokes?: { x: number; y: number }[][];
  color?: string;
  thickness?: number;
}

// An additional player on a duo/trio card. The primary player stays on the
// top-level CardDesign fields (cutout_url/transform/signature/name); each extra
// subject carries its own cutout, placement, name, and signature.
export interface CardSubject {
  cutout_url: string;
  transform: { x: number; y: number; scale: number; rotation?: number };
  name: string; // first name shown on the shared name plate
  signature?: CardSignature | null;
  // Links this extra subject to a real player so a group card can be saved to
  // all featured players. Absent = a free-text/guest name (no player row).
  player_id?: string | null;
}

// The duo/trio back: a shared set of fun questions (no per-player stat columns).
export interface CardDuo {
  questions: string[];
  answers: Record<string, string>; // keyed by question text
  // Optional "duo match" — a famous pro pairing (teammates or brothers) this
  // pair plays like. The duo analog of the solo card's look_alike.
  match?: CardDuoMatch | null;
}

// A famous pro duo the pair is matched to (shown on the duo/trio back).
export interface CardDuoMatch {
  name: string; // "Stephen Curry & Klay Thompson"
  blurb?: string; // one line on what makes them a great duo / how they match
  photos?: string[]; // up to 2 pro photos (Wikipedia), one per member, in order
}

export type CardOrientation = "portrait" | "landscape";

// A team logo placed on the front of the card. Position/size stored as fractions
// of the stage (same convention as CardSignature) so it scales across screens.
// The image is used as-is (expected to be a transparent PNG) — no background
// removal, unlike a player photo.
export interface CardLogo {
  url: string;
  x: number; // center X, fraction of stage width
  y: number; // center Y, fraction of stage height
  scale: number; // multiplier against the base on-card width
  rotation?: number;
}

export interface CardDesign {
  cutout_url: string;
  // Raw photo on a draft saved from the bulk upload, before any design work.
  // cutout_url stays "" until the editor removes this photo's background.
  source_photo_url?: string | null;
  sport?: CardSport;
  // Card shape. Absent = portrait (2.5×3.5, the original). Landscape is 3.5×2.5.
  orientation?: CardOrientation;
  // Additional players for a duo/trio card. Absent/empty = a normal solo card.
  extra_subjects?: CardSubject[];
  // Present on a duo/trio card: the shared back questions + answers.
  duo?: CardDuo;
  background:
    | { type: "template"; id: string }
    | { type: "image"; url: string };
  transform: { x: number; y: number; scale: number; rotation?: number };
  text: {
    team_name: string;
    age_group: string | null;
    season: string | null;
    name_line1: string;
    name_line2: string;
    color_scheme: "light" | "dark";
    name_font?: string;
    name_size?: number; // multiplier 0.5–1.5 against the base
    name_italic?: boolean;
    // Card-front design id (cardgen/front-designs). Absent = "chevron" (Classic).
    team_style?: string;
    // Team colors as hex. Absent = follow the frame, else white/black.
    team_primary?: string;
    team_secondary?: string;
    // Legacy preset-palette id from the first team-style picker; read-only,
    // mapped to team_primary/team_secondary when a card is opened.
    team_colors?: string;
    // Show the head/assistant coaches (back.stats) on the front.
    front_coaches?: boolean;
  };
  back?: CardBackDesign;
  // Number of copies "in circulation" — shown as a limited-edition stamp on the
  // front. Null/absent = no stamp.
  circulation?: number | null;
  // Hand-drawn signature placed on the front (the primary player's).
  signature?: CardSignature | null;
  // Optional team logo placed on the front. Absent = no logo.
  logo?: CardLogo | null;
  // Optional team logo placed on the BACK — reuses the front logo's image, but
  // carries its own independent placement. Absent = no back logo.
  back_logo?: CardLogo | null;
  // Optional decorative frame on the FRONT (id from cardgen/frames). Draws a
  // border + colored team/player name plates. Absent/"none" = no frame.
  frame?: string | null;
}

export interface CardBackDesign {
  stats: {
    position: string;
    height: string;
    jersey: string;
    age: string;
    favorite_team: string;
    favorite_player: string;
    signature_move: string;
    favorite_drill: string;
    // Fun "questionnaire" fields — the player's answers, all optional.
    biggest_fan: string;
    loudest_parent: string;
    hype_song: string;
    // Coaching staff — optional. `assistant_coaches` is free text (e.g. a
    // comma-separated list).
    coach: string;
    assistant_coaches: string;
  };
  scouting_report: string;
  // A short quote from the player about their season.
  season_quote?: string;
  look_alike: string;
  look_alike_photo?: string | null; // photo of the matched pro player
  look_alike_blurb?: string; // one-line play-style description of the pro
  // Small headshot shown in the upper-right of the back, with object-position
  // (0–100) so it can be panned within its circle.
  headshot_url?: string | null;
  headshot_x?: number | null;
  headshot_y?: number | null;
}

export interface RosterEntry {
  id: string;
  user_id: string;
  team_id: string;
  player_id: string;
  jersey_number: number | null;
  status: "active" | "inactive";
  created_at: string;
}

// ── Team events (signup pages) ───────────────────────────────────────────────

export type EventStatus = "draft" | "published" | "closed";

export type EventFieldType =
  | "text"
  | "textarea"
  | "number"
  | "select"
  | "checkbox"
  | "yesno"
  | "date";

// A reusable roster tag category (per coach). Values are stored per roster entry
// (team + player) in roster.tags, keyed by this id.
export interface RosterTagType {
  id: string;
  name: string;
  options: string[];
  // Per-option color key (palette name), index-aligned with `options`. May be
  // shorter than options / contain "" — those fall back to an auto color.
  option_colors: string[];
  position: number;
}

export interface EventRecord {
  id: string;
  team_id: string | null;
  slug: string;
  title: string;
  description: string | null;
  location: string | null;
  starts_at: string | null;
  ends_at: string | null;
  image_urls: string[];
  pay_url: string | null;
  pay_instructions: string | null;
  signup_deadline: string | null;
  status: EventStatus;
  // Automatic reminder: send N days before the event (null = off). reminder_note
  // is an optional coach message included in every reminder; reminder_sent_at
  // guards the cron against re-sending the automatic one.
  reminder_days_before: number | null;
  reminder_note: string | null;
  reminder_sent_at: string | null;
  // Shown on the signup page to families the coach comped (see event_comps).
  comp_message?: string | null;
  created_at: string;
}

export interface EventField {
  id: string;
  event_id: string;
  label: string;
  field_type: EventFieldType;
  options: string[];
  required: boolean;
  position: number;
  // Dependent fields: shown only while the parent field's answer matches
  // parent_value (yesno/checkbox → "yes"|"no"; select → the option text).
  parent_field_id?: string | null;
  parent_value?: string | null;
  // Optional explanation + example images rendered under the question.
  help_text?: string | null;
  help_images?: string[];
}

export interface EventTierField {
  id: string;
  tier_id: string;
  label: string;
  field_type: EventFieldType;
  options: string[];
  required: boolean;
  position: number;
  // Adjusts the attendee's price when this Yes/No or checkbox field is answered
  // yes/checked (cents; may be negative for a discount). Ignored for other types.
  price_adjust_cents: number;
  // For select fields: cents per option, index-aligned with `options`. Picking
  // an option adds its amount to the attendee's price.
  option_prices: number[];
  // Dependent fields: shown only while the parent field's answer matches
  // parent_value (yesno/checkbox → "yes"|"no"; select → the option text).
  parent_field_id?: string | null;
  parent_value?: string | null;
  // Optional explanation + example images rendered under the question.
  help_text?: string | null;
  help_images?: string[];
}

// Pickable values for the standard player/sibling attributes, so these are
// dropdowns (grade, shirt size) / a calendar (birthdate) everywhere they're
// collected — the event signup tiers and the in-app siblings editor.
export const GRADE_OPTIONS = [
  "Pre-K", "K", "1st", "2nd", "3rd", "4th", "5th", "6th", "7th", "8th", "9th", "10th", "11th", "12th",
];
export const SHIRT_SIZE_OPTIONS = [
  "YXS", "YS", "YM", "YL", "YXL", "AXS", "AS", "AM", "AL", "AXL", "AXXL",
];

// Roster attributes that can be prefilled per kid on the Player tier.
export type PlayerAttributeKey = "grade" | "shirt_size" | "date_of_birth";

export const PLAYER_ATTRIBUTE_CATALOG: {
  key: PlayerAttributeKey;
  label: string;
  field_type: EventFieldType;
  options?: string[];
}[] = [
  { key: "grade", label: "Grade", field_type: "select", options: GRADE_OPTIONS },
  { key: "shirt_size", label: "Shirt size", field_type: "select", options: SHIRT_SIZE_OPTIONS },
  { key: "date_of_birth", label: "Birthdate", field_type: "date" },
];

export interface EventPriceTier {
  id: string;
  event_id: string;
  label: string;
  amount_cents: number;
  position: number;
  is_player: boolean;
  collect_attendees: boolean;
  player_attributes: PlayerAttributeKey[];
  is_sibling: boolean;
  is_parent: boolean;
}

// A saved family sibling, remembered across events.
export interface SavedSibling {
  name: string;
  attributes: Record<string, string | number | boolean>;
}

export interface EventPriceTierWithFields extends EventPriceTier {
  event_tier_fields: EventTierField[];
}

// A player (kid) returned by identifyParent, used to prefill attendees.
export interface SignupPlayer {
  id: string;
  name: string;
  grade: string | null;
  shirt_size: string | null;
  date_of_birth: string | null;
}

// Per-attendee RSVP status. Declined attendees are still recorded (so the coach
// can see who's not coming) but never count toward the total. Defaults to
// "attending" for older rows that predate this field.
export type AttendeeStatus = "attending" | "declined";

// One paid unit on a signup. For attendee-collecting tiers, name + attributes
// are filled; for count-only tiers, name is null (qty = number of entries).
export interface SignupAttendee {
  tier_id: string;
  tier_label: string;
  amount_cents: number;
  is_player: boolean;
  // Links a roster kid (players.id); absent on legacy rows.
  player_id?: string | null;
  name: string | null;
  attributes: Record<string, string | number | boolean>;
  status?: AttendeeStatus;
}

export interface EventSignup {
  id: string;
  event_id: string;
  parent_id: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  responses: Record<string, string | number | boolean>;
  attendees: SignupAttendee[];
  total_cents: number;
  // The parent responded "can't make it" (or marked everyone not-attending):
  // recorded as a signup so the invite resolves, but nobody's attending/charged.
  declined: boolean;
  paid: boolean;
  paid_at: string | null;
  // Priced as a comped family (event_comps): $0, nothing to collect.
  comped?: boolean;
  coach_notes: string | null;
  created_at: string;
}

export interface EventView {
  id: string;
  event_id: string;
  parent_id: string | null;
  visitor_key: string | null;
  created_at: string;
}

// An event with its builder pieces loaded.
export interface EventWithDetails extends EventRecord {
  event_fields: EventField[];
  event_price_tiers: EventPriceTierWithFields[];
}

// ── Roster questions (coach info collection) ──────────────────────────────────
export type QuestionAnswerType = "text" | "number" | "select" | "bool";
export type QuestionSetStatus = "open" | "closed";

export interface QuestionSet {
  id: string;
  user_id: string;
  title: string;
  description: string | null;
  status: QuestionSetStatus;
  message_template: string | null;
  created_at: string;
}

export interface Question {
  id: string;
  set_id: string;
  user_id: string;
  prompt: string;
  help_text: string | null;
  answer_type: QuestionAnswerType;
  options: string[];
  // Extra kid data shown beside this question — profile keys ("shirt_size" |
  // "grade" | "age") or another question ("q:<id>"). See app/(protected)/questions/ref-fields.ts.
  ref_fields: string[];
  position: number;
  created_at: string;
}

export interface QuestionAnswer {
  id: string;
  question_id: string;
  player_id: string;
  user_id: string;
  value: string | null;
  updated_at: string;
}
