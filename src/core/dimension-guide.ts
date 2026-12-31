/**
 * What each scoring dimension of an audit means: what to look for, and what
 * a page that scores 0 and one that scores 10 are like. A name alone leaves
 * the scale to whoever scores, and two scores of the same page then differ
 * by what the word was taken to mean.
 */
import type { z } from "zod";

import type { ScoringDimensionEnum } from "./types.js";

export type ScoringDimension = z.infer<typeof ScoringDimensionEnum>;

export interface DimensionGuide {
  what_to_look_for: string;
  "0": string;
  "10": string;
}

export const DIMENSION_GUIDE: Readonly<Record<ScoringDimension, DimensionGuide>> = {
  completion: {
    what_to_look_for: "Whether the visitor can do what they came for, from the first page to the last step.",
    "0": "The task cannot be finished: a dead end, a button that does nothing, an error with no way on.",
    "10": "Finished without a detour, and the page says that it is done.",
  },
  localization: {
    what_to_look_for: "Language, currency, dates, units and names in the form the persona uses at home; text left in another language; words cut off after translation.",
    "0": "The page is in a language the persona does not read, or half translated.",
    "10": "Reads as if written there: every text, price, date and format is the local one.",
  },
  visual_polish: {
    what_to_look_for: "Alignment, spacing, text that overlaps or is cut off, broken images, contrast, anything wider than the screen.",
    "0": "Broken layout: text on text, missing images, parts off the screen.",
    "10": "Nothing out of place at this screen size, down to the small print.",
  },
  trust_signals: {
    what_to_look_for: "Who runs the site and how to reach them, prices and terms before a commitment, claims with something behind them, no pressure or traps.",
    "0": "No company, no contact, made-up urgency, costs that appear only at the end.",
    "10": "Who, what, how much and how to cancel are plain before anything is asked for.",
  },
  time_to_value: {
    what_to_look_for: "How soon the visitor gets something useful: the first screen, the steps and fields before it, waiting.",
    "0": "A long form, a tour or a wall before anything can be seen or tried.",
    "10": "The first screen already helps, and each further step is worth it.",
  },
  error_density: {
    what_to_look_for: "Error messages, failed requests, script errors, dead links and empty parts met on the way.",
    "0": "Something fails on most pages.",
    "10": "Nothing failed on any page of the walk.",
  },
  ui_consistency: {
    what_to_look_for: "The same thing looking, called and behaving the same everywhere: buttons, wording, icons, headers.",
    "0": "Every page looks as if it came from another site.",
    "10": "What was learned on one page holds on all of them.",
  },
  data_integrity: {
    what_to_look_for: "Numbers and facts that agree with each other and with what was entered: totals, counts, dates, names, and after a reload.",
    "0": "Totals are wrong, or what was entered is lost or changed.",
    "10": "Everything shown agrees, on every page and after a reload.",
  },
  payment_flow_clarity: {
    what_to_look_for: "The full price, tax, period, renewal and refund before paying, what the payment button does, and what follows a failure.",
    "0": "The visitor cannot tell what is charged, when, or whether it went through.",
    "10": "Amount, period and renewal stand next to the button, and the result is stated.",
  },
  workflow_visibility: {
    what_to_look_for: "Whether it shows where the visitor is, what is going on, what is left and how to go back.",
    "0": "Long silences, and no telling whether anything is happening.",
    "10": "Each step says where it is, how far along, and what comes next.",
  },
  output_quality: {
    what_to_look_for: "The thing the product makes: right, complete, usable as it is.",
    "0": "Unusable or empty.",
    "10": "Could be used or sent without a change.",
  },
  email_design: {
    what_to_look_for: "A message's sender, subject and layout, one clear thing to do, and links that work.",
    "0": "Looks like spam, or cannot be read.",
    "10": "Clear who it is from, what it wants, and right on a small screen.",
  },
  compliance: {
    what_to_look_for: "Terms, privacy and cookie choices that can be found, refused as easily as accepted, and are respected.",
    "0": "No terms or privacy page, or consent taken without asking.",
    "10": "Every choice is asked for, equal in weight, and kept.",
  },
  extension_responsiveness: {
    what_to_look_for: "How soon a browser extension's popup, panel or badge reacts, and whether the page stays usable.",
    "0": "Does not open, or blocks the page.",
    "10": "Reacts at once and never gets in the page's way.",
  },
  ai_quality: {
    what_to_look_for: "Answers a built-in assistant gives: right, to the point, honest about what it does not know.",
    "0": "Wrong or made up, and said with confidence.",
    "10": "Right and useful, with its limits stated.",
  },
  sync_reliability: {
    what_to_look_for: "The same data in every tab and after a reload, sign-out or return.",
    "0": "Changes vanish or come back.",
    "10": "Every place shows the last change at once.",
  },
  information_density: {
    what_to_look_for: "Whether the amount on a screen fits its purpose: what matters first, no filler, no wall of text.",
    "0": "What the visitor needs is buried, or the screen says nothing.",
    "10": "What matters is seen first and the rest is where one would look for it.",
  },
  accessibility: {
    what_to_look_for: "Contrast and text size (dom.summary ends with the smallest and the faintest text, measured, when it is hard to read), labels on fields and buttons (it lists controls and their names), headings in order, reach by keyboard.",
    "0": "Text too faint or small to read, unnamed controls.",
    "10": "Readable, every control named, and usable without a mouse.",
  },
};
