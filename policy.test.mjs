import test from 'node:test';
import assert from 'node:assert/strict';
import { isEventEligible, attendanceTransition, activeSeatCount } from './policy.mjs';

const event = {
  id: 'evt-1',
  eligibleGroups: [],
  eligibleMemberIds: [],
  primaryMemberIds: ['president'],
  substituteMemberIds: ['vice-president']
};

test('only the substitute can request when the titular has no active request', () => {
  assert.equal(isEventEligible(event, { id: 'vice-president', roleKey: 'VP_INSTITUTIONAL' }), true);
  assert.equal(isEventEligible(event, { id: 'random-member', roleKey: 'BOARD_MEMBER' }), false);
});

test('a substitute is blocked while any titular request or confirmation is active', () => {
  assert.equal(isEventEligible(event, { id: 'vice-president', roleKey: 'VP_INSTITUTIONAL' }, ['president']), false);
});

test('group and individual eligibility can be combined without duplicate seats', () => {
  const mixed = { ...event, eligibleGroups: ['EXECUTIVE_COMMITTEE'], eligibleMemberIds: ['member-a', 'member-a'] };
  assert.equal(isEventEligible(mixed, { id: 'vice-president', roleKey: 'VP_INSTITUTIONAL' }), true);
  assert.equal(isEventEligible(mixed, { id: 'member-a', roleKey: 'BOARD_MEMBER' }), true);
  assert.equal(isEventEligible(mixed, { id: 'member-b', roleKey: 'BOARD_MEMBER' }), false);
});

test('attendance actions only allow valid status transitions', () => {
  assert.equal(attendanceTransition('approve', 'REQUESTED'), 'CONFIRMED');
  assert.equal(attendanceTransition('approve', 'CANCELLED'), null);
  assert.equal(attendanceTransition('reject', 'CONFIRMED'), null);
  assert.equal(attendanceTransition('attended', 'CONFIRMED'), 'ATTENDED');
  assert.equal(attendanceTransition('attended', 'REQUESTED'), null);
});

test('requests and confirmed attendances both consume places', () => {
  assert.equal(activeSeatCount(['REQUESTED', 'CONFIRMED', 'CANCELLED', 'REJECTED']), 2);
});
