import type { AskAnswer, AskQuestion } from '../../src/types/ask.js'

export interface InboxAnswer { selected: string[]; otherOn: boolean; other: string; note: string; text: string }
export interface InboxState { questions: AskQuestion[]; answers: InboxAnswer[]; current: number }

export function initState(questions: AskQuestion[]): InboxState
export function isAnswered(state: InboxState, i: number): boolean
export function unansweredCount(state: InboxState): number
export function nextUnanswered(state: InboxState): number
export function canSend(state: InboxState): boolean
export function goTo(state: InboxState, i: number): InboxState
export function pickSingle(state: InboxState, i: number, label: string): InboxState
export function toggleMulti(state: InboxState, i: number, label: string): InboxState
export function toggleOther(state: InboxState, i: number): InboxState
export function setOther(state: InboxState, i: number, other: string): InboxState
export function setNote(state: InboxState, i: number, note: string): InboxState
export function setText(state: InboxState, i: number, text: string): InboxState
export function advance(state: InboxState): InboxState
export function buildAnswers(state: InboxState): AskAnswer[]
