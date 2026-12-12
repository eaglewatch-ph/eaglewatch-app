// lib/website-leads/__tests__/applicant-status.test.ts
import { describe, it, expect } from 'vitest'
import {
  normalizeMobile,
  applicantStatusLabel,
  APPLICANT_STATUS_TONE,
} from '@/lib/website-leads/applicant-status'

// ---------------------------------------------------------------------------
// normalizeMobile
// ---------------------------------------------------------------------------
describe('normalizeMobile', () => {
  it('handles +63 international prefix', () => {
    expect(normalizeMobile('+639171234567')).toBe('9171234567')
  })
  it('handles leading 0 (local format)', () => {
    expect(normalizeMobile('09171234567')).toBe('9171234567')
  })
  it('handles bare 10-digit NSN', () => {
    expect(normalizeMobile('9171234567')).toBe('9171234567')
  })
  it('strips spaces and dashes (+63 formatted)', () => {
    expect(normalizeMobile('+63 917 123 4567')).toBe('9171234567')
  })
  it('strips spaces and dashes (0 prefix formatted)', () => {
    expect(normalizeMobile('0917-123-4567')).toBe('9171234567')
  })
  it('strips parens and spaces', () => {
    expect(normalizeMobile('(0917) 123-4567')).toBe('9171234567')
  })
  it('handles 63 prefix without + sign', () => {
    expect(normalizeMobile('639171234567')).toBe('9171234567')
  })
  it('returns empty string for null', () => {
    expect(normalizeMobile(null)).toBe('')
  })
  it('returns empty string for undefined', () => {
    expect(normalizeMobile(undefined)).toBe('')
  })
  it('returns empty string for empty string', () => {
    expect(normalizeMobile('')).toBe('')
  })
  it('returns whatever digits remain for a short input (no padding)', () => {
    expect(normalizeMobile('123')).toBe('123')
  })
  it('returns last 10 digits for an over-long input', () => {
    // 12 digits → last 10
    expect(normalizeMobile('123456789012')).toBe('3456789012')
  })
})

// ---------------------------------------------------------------------------
// APPLICANT_STATUS_TONE
// ---------------------------------------------------------------------------
describe('APPLICANT_STATUS_TONE', () => {
  it('maps new → received', () => {
    expect(APPLICANT_STATUS_TONE.new).toBe('received')
  })
  it('maps screening → review', () => {
    expect(APPLICANT_STATUS_TONE.screening).toBe('review')
  })
  it('maps interview → shortlisted', () => {
    expect(APPLICANT_STATUS_TONE.interview).toBe('shortlisted')
  })
  it('maps hired → selected', () => {
    expect(APPLICANT_STATUS_TONE.hired).toBe('selected')
  })
  it('maps rejected → closed', () => {
    expect(APPLICANT_STATUS_TONE.rejected).toBe('closed')
  })
})

// ---------------------------------------------------------------------------
// applicantStatusLabel — English
// ---------------------------------------------------------------------------
describe('applicantStatusLabel (en)', () => {
  it('new: status = "Received"', () => {
    expect(applicantStatusLabel('new', 'en').status).toBe('Received')
  })
  it('new: nextStep matches spec copy exactly', () => {
    expect(applicantStatusLabel('new', 'en').nextStep).toBe(
      "We've received your application and it's in the queue. There's nothing you need to do right now.",
    )
  })

  it('screening: status = "Under review"', () => {
    expect(applicantStatusLabel('screening', 'en').status).toBe('Under review')
  })
  it('screening: nextStep matches spec copy exactly', () => {
    expect(applicantStatusLabel('screening', 'en').nextStep).toBe(
      "Our recruitment team is reviewing your application. We'll reach out if you're shortlisted.",
    )
  })

  it('interview: status = "Shortlisted — interview stage"', () => {
    expect(applicantStatusLabel('interview', 'en').status).toBe(
      'Shortlisted — interview stage',
    )
  })
  it('interview: nextStep matches spec copy exactly', () => {
    expect(applicantStatusLabel('interview', 'en').nextStep).toBe(
      "You've been shortlisted. Our team will contact you to arrange an interview.",
    )
  })

  it('hired: status = "Selected — we\'ll contact you"', () => {
    expect(applicantStatusLabel('hired', 'en').status).toBe(
      "Selected — we'll contact you",
    )
  })
  it('hired: nextStep matches spec copy exactly', () => {
    expect(applicantStatusLabel('hired', 'en').nextStep).toBe(
      "Congratulations! You've been selected. We'll contact you shortly with the next steps.",
    )
  })

  it('rejected: status = "Not selected at this time"', () => {
    expect(applicantStatusLabel('rejected', 'en').status).toBe(
      'Not selected at this time',
    )
  })
  it('rejected: nextStep matches spec copy exactly', () => {
    expect(applicantStatusLabel('rejected', 'en').nextStep).toBe(
      'Thank you for your interest. We won\'t be moving forward at this time, but we encourage you to apply again in the future.',
    )
  })
})

// ---------------------------------------------------------------------------
// applicantStatusLabel — Filipino
// ---------------------------------------------------------------------------
describe('applicantStatusLabel (fil)', () => {
  it('new: status = "Natanggap"', () => {
    expect(applicantStatusLabel('new', 'fil').status).toBe('Natanggap')
  })
  it('new: nextStep matches spec copy exactly', () => {
    expect(applicantStatusLabel('new', 'fil').nextStep).toBe(
      'Natanggap na namin ang iyong aplikasyon at nasa pila na ito. Wala ka munang kailangang gawin sa ngayon.',
    )
  })

  it('screening: status = "Sinusuri"', () => {
    expect(applicantStatusLabel('screening', 'fil').status).toBe('Sinusuri')
  })
  it('screening: nextStep matches spec copy exactly', () => {
    expect(applicantStatusLabel('screening', 'fil').nextStep).toBe(
      'Sinusuri ng aming recruitment team ang iyong aplikasyon. Kokontakin ka namin kung ikaw ay ma-shortlist.',
    )
  })

  it('interview: status = "Na-shortlist — yugto ng panayam"', () => {
    expect(applicantStatusLabel('interview', 'fil').status).toBe(
      'Na-shortlist — yugto ng panayam',
    )
  })
  it('interview: nextStep matches spec copy exactly', () => {
    expect(applicantStatusLabel('interview', 'fil').nextStep).toBe(
      'Ikaw ay na-shortlist. Kokontakin ka ng aming team upang ayusin ang iyong panayam (interview).',
    )
  })

  it('hired: status = "Napili — kokontakin ka namin"', () => {
    expect(applicantStatusLabel('hired', 'fil').status).toBe(
      'Napili — kokontakin ka namin',
    )
  })
  it('hired: nextStep matches spec copy exactly', () => {
    expect(applicantStatusLabel('hired', 'fil').nextStep).toBe(
      'Binabati kita! Ikaw ay napili. Kokontakin ka namin sa lalong madaling panahon para sa mga susunod na hakbang.',
    )
  })

  it('rejected: status = "Hindi napili sa ngayon"', () => {
    expect(applicantStatusLabel('rejected', 'fil').status).toBe(
      'Hindi napili sa ngayon',
    )
  })
  it('rejected: nextStep matches spec copy exactly', () => {
    expect(applicantStatusLabel('rejected', 'fil').nextStep).toBe(
      'Salamat sa iyong interes. Hindi kami magpapatuloy sa ngayon, ngunit hinihikayat ka naming mag-apply muli sa hinaharap.',
    )
  })
})

// ---------------------------------------------------------------------------
// EN ≠ FIL sanity check
// ---------------------------------------------------------------------------
describe('EN vs FIL sanity', () => {
  it('new status label differs between EN and FIL', () => {
    expect(applicantStatusLabel('new', 'en').status).not.toBe(
      applicantStatusLabel('new', 'fil').status,
    )
  })
  it('rejected nextStep differs between EN and FIL', () => {
    expect(applicantStatusLabel('rejected', 'en').nextStep).not.toBe(
      applicantStatusLabel('rejected', 'fil').nextStep,
    )
  })
})
