// lib/applicants/copy.ts
//
// Every text the applicant's page and the room screen show, in English and Filipino. Placeholders ({n}, {t}, {name})
// are filled with fillCopy. HR confirms the Filipino before the poster goes up.

import type { PositionKey } from './types'

/** The wording of `consent` below. A new wording gets a new version. */
export const CONSENT_VERSION = 'line-2026-12-v2'

export type ApplyCopy = {
  // applicant's page: header and start form
  language: string
  languageName: string
  title: string
  firstName: string
  lastName: string
  cell: string
  position: string
  positions: Record<PositionKey, string>
  adultQuestion: string
  yes: string
  no: string
  notAdult: string
  consent: string
  roomCode: string
  roomCodeHelp: string
  getNumber: string
  getTodayNumber: string
  sending: string
  checkNotLoaded: string
  checkAgain: string
  // in line
  yourNumber: string
  waiting: string
  called: string
  notHere: string
  done: string
  soundOn: string
  notRemembered: string
  welcomeBack: string
  otherPerson: string
  otherPersonInLine: string
  signUpOther: string
  cancel: string
  connectionLost: string
  // refusals
  wrongCode: string
  closed: string
  nameInvalid: string
  cellInvalid: string
  positionRequired: string
  adultRequired: string
  consentRequired: string
  codeInvalid: string
  rateLimited: string
  verificationFailed: string
  noSession: string
  tryAgain: string
  // room screen
  screenKey: string
  screenKeyOpen: string
  screenKeyWrong: string
  screenKeyEnded: string
  nowCalling: string
  next: string
  table: string
  signUpAt: string
  nobodyCalled: string
  nobodyWaiting: string
  screenStale: string
  // sign-up poster (WIFI QR page): both languages print on one sheet
  posterTitle: string
  posterScan: string
  posterAddress: string
  posterNoPhone: string
}

export const COPY: Record<'en' | 'fil', ApplyCopy> = {
  en: {
    language: 'Language',
    languageName: 'English',
    title: 'Apply at Eagle Watch',
    firstName: 'First name',
    lastName: 'Last name',
    cell: 'Cell number',
    position: 'Position you are applying for',
    positions: {
      security_guard: 'Security Guard',
      supervisor: 'Supervisor',
      security_assistant: 'Security Assistant',
      office: 'Office staff',
    },
    adultQuestion: 'Are you 18 or older?',
    yes: 'Yes',
    no: 'No',
    notAdult: 'You must be 18 or older to apply. Nothing was saved.',
    consent:
      'I agree that Eagle Watch may keep my name, cell number and application details to process my job application. I may ask HR to see, correct or delete them.',
    roomCode: 'Room code',
    roomCodeHelp: "Type today's room code. It is on the screen in the HR room, or ask HR.",
    getNumber: 'Get my number',
    getTodayNumber: "Get today's number",
    sending: 'Sending…',
    checkNotLoaded: 'The check that you are a person could not load. Try again, or ask HR to add you.',
    checkAgain: 'Try again',
    yourNumber: 'Your number',
    waiting: '{n} ahead of you. Keep this page open.',
    called: 'Go to Table {t}',
    notHere: 'We called your number. Please go to the HR desk.',
    done: 'You are finished in the line for today. HR will tell you the next step.',
    soundOn: 'Sound on',
    notRemembered:
      'This phone blocks cookies, so this page cannot update. Your number is saved. Write it down, stay in the HR room and watch the screen for your number. Do not close this page.',
    welcomeBack: "Welcome back, {name}. Get today's number.",
    otherPerson: 'Not {name}? Sign up another person',
    otherPersonInLine:
      'This phone will then follow the new person. Your number {n} stays in line: watch the screen in the room.',
    signUpOther: 'Sign up another person',
    cancel: 'Cancel',
    connectionLost: 'No connection. Your number is safe. We keep trying.',
    wrongCode: "That is not today's code. Check the screen or ask HR.",
    closed: 'Sign-up is closed for today. Please come back on the next working day.',
    nameInvalid: 'Type your first name and your last name.',
    cellInvalid: 'Type your 11-digit cell number, starting with 09.',
    positionRequired: 'Choose a position.',
    adultRequired: 'Answer if you are 18 or older.',
    consentRequired: 'Tick the box to agree before you continue.',
    codeInvalid: 'The room code is 4 digits.',
    rateLimited: 'Too many tries. Please wait a few minutes and try again.',
    verificationFailed: 'We could not check that you are a person. Please try again.',
    noSession: 'This phone no longer has your sign-up. Please sign up again.',
    tryAgain: 'Something went wrong. Please try again.',
    screenKey: 'Screen key (HR: Applicants, Line settings)',
    screenKeyOpen: 'Open the screen',
    screenKeyWrong: 'That screen key is not right. Ask HR.',
    screenKeyEnded: 'This screen key has ended. Ask HR for the new one.',
    nowCalling: 'Now calling',
    next: 'Next',
    table: 'Table',
    signUpAt: 'Sign up at',
    nobodyCalled: 'No one is being called.',
    nobodyWaiting: 'No numbers waiting.',
    screenStale: 'Connection lost, numbers may be old',
    posterTitle: '2. Sign up as an applicant',
    posterScan: 'Scan with your phone camera to sign up',
    posterAddress: 'Or type this address',
    posterNoPhone: 'Ask HR if you have no phone.',
  },
  fil: {
    language: 'Wika',
    languageName: 'Filipino',
    title: 'Mag-apply sa Eagle Watch',
    firstName: 'Pangalan (first name)',
    lastName: 'Apelyido (last name)',
    cell: 'Cell number',
    position: 'Posisyon na ina-apply-an mo',
    positions: {
      security_guard: 'Security Guard',
      supervisor: 'Supervisor',
      security_assistant: 'Security Assistant',
      office: 'Office staff',
    },
    adultQuestion: '18 taong gulang pataas ka na ba?',
    yes: 'Oo',
    no: 'Hindi',
    notAdult: 'Kailangang 18 taong gulang pataas para makapag-apply. Walang na-save.',
    consent:
      'Pumapayag ako na itago ng Eagle Watch ang aking pangalan, cell number at detalye ng aplikasyon para iproseso ang aking pag-a-apply. Maaari kong hilingin sa HR na makita, itama o burahin ang mga ito.',
    roomCode: 'Room code',
    roomCodeHelp: 'I-type ang room code ngayong araw. Nasa screen ito sa HR room, o magtanong sa HR.',
    getNumber: 'Kunin ang number ko',
    getTodayNumber: 'Kumuha ng number ngayong araw',
    sending: 'Ipinapadala…',
    checkNotLoaded: 'Hindi na-load ang pag-check na tao ka. Subukan ulit, o hilingin sa HR na idagdag ka.',
    checkAgain: 'Subukan ulit',
    yourNumber: 'Ang number mo',
    waiting: '{n} pa ang nauuna sa iyo. Huwag isara ang page na ito.',
    called: 'Pumunta sa Table {t}',
    notHere: 'Tinawag na ang number mo. Pumunta sa HR desk.',
    done: 'Tapos ka na sa pila ngayong araw. Sasabihin ng HR ang susunod na hakbang.',
    soundOn: 'Buksan ang tunog',
    notRemembered:
      'Naka-block ang cookies sa phone na ito, kaya hindi maa-update ang page na ito. Naka-save ang number mo. Isulat ito, manatili sa HR room at abangan ang number mo sa screen. Huwag isara ang page na ito.',
    welcomeBack: 'Welcome back, {name}. Kumuha ng number ngayong araw.',
    otherPerson: 'Hindi ikaw si {name}? Mag-sign up ng iba',
    otherPersonInLine:
      'Ang susundan na ng phone na ito ay ang bagong tao. Nasa pila pa rin ang number {n} mo: tingnan ang screen sa kuwarto.',
    signUpOther: 'Mag-sign up ng iba',
    cancel: 'Huwag na',
    connectionLost: 'Walang koneksyon. Hindi mawawala ang number mo. Sinusubukan ulit namin.',
    wrongCode: 'Hindi iyan ang code ngayong araw. Tingnan ang screen o magtanong sa HR.',
    closed: 'Sarado na ang sign-up ngayong araw. Bumalik sa susunod na araw ng trabaho.',
    nameInvalid: 'I-type ang pangalan at apelyido mo.',
    cellInvalid: 'I-type ang 11-digit na cell number mo, nagsisimula sa 09.',
    positionRequired: 'Pumili ng posisyon.',
    adultRequired: 'Sagutin kung 18 taong gulang pataas ka na.',
    consentRequired: 'Lagyan ng check ang kahon para pumayag bago magpatuloy.',
    codeInvalid: 'Ang room code ay 4 na numero.',
    rateLimited: 'Masyadong maraming subok. Maghintay ng ilang minuto at subukan ulit.',
    verificationFailed: 'Hindi namin ma-verify na tao ka. Subukan ulit.',
    noSession: 'Wala na sa phone na ito ang sign-up mo. Mag-sign up ulit.',
    tryAgain: 'May nangyaring problema. Subukan ulit.',
    screenKey: 'Screen key (HR: Applicants, Line settings)',
    screenKeyOpen: 'Buksan ang screen',
    screenKeyWrong: 'Mali ang screen key. Magtanong sa HR.',
    screenKeyEnded: 'Tapos na ang screen key na ito. Humingi ng bago sa HR.',
    nowCalling: 'Tinatawag ngayon',
    next: 'Susunod',
    table: 'Table',
    signUpAt: 'Mag-sign up sa',
    nobodyCalled: 'Wala pang tinatawag.',
    nobodyWaiting: 'Walang naghihintay.',
    screenStale: 'Walang koneksyon, baka luma na ang mga number',
    posterTitle: '2. Mag-sign up bilang aplikante',
    posterScan: 'I-scan gamit ang camera ng phone mo para mag-sign up',
    posterAddress: 'O i-type ang address na ito',
    posterNoPhone: 'Magtanong sa HR kung wala kang phone.',
  },
}

/** Fills `{n}`, `{t}`, `{name}`. A placeholder with no value stays as written. */
export function fillCopy(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => (Object.hasOwn(values, key) ? String(values[key]) : whole))
}

/** Line numbers are always shown with three digits (`014`). */
export function formatLineNumber(n: number): string {
  return String(n).padStart(3, '0')
}
