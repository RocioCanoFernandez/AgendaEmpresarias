const GROUP_ROLES = {
  ALL_BOARD: ['PRESIDENT', 'VP_INSTITUTIONAL', 'VP_COMMUNICATION', 'SECRETARY', 'TREASURER', 'BOARD_MEMBER'],
  EXECUTIVE_COMMITTEE: ['PRESIDENT', 'VP_INSTITUTIONAL', 'VP_COMMUNICATION', 'SECRETARY', 'TREASURER'],
  PRESIDENT: ['PRESIDENT'],
  PRESIDENT_AND_VICEPRESIDENTS: ['PRESIDENT', 'VP_INSTITUTIONAL', 'VP_COMMUNICATION'],
  VICEPRESIDENTS: ['VP_INSTITUTIONAL', 'VP_COMMUNICATION'],
  VOCALIAS: ['BOARD_MEMBER']
};

export function isEventEligible(event, member, activeAttendanceMemberIds = []) {
  const groups = Array.isArray(event.eligibleGroups) ? event.eligibleGroups : [];
  const directIds = [
    ...(event.eligibleMemberIds || []),
    ...(event.primaryMemberIds || [])
  ];
  if ((event.substituteMemberIds || []).includes(member.id)) {
    const titularHasRequestedOrConfirmed = (event.primaryMemberIds || []).some(id => activeAttendanceMemberIds.includes(id));
    if (titularHasRequestedOrConfirmed) return false;
  }
  if (directIds.includes(member.id) || (event.substituteMemberIds || []).includes(member.id)) return true;
  return groups.some(group => (GROUP_ROLES[group] || []).includes(member.roleKey));
}

export function attendanceTransition(action, currentStatus) {
  const allowed = {
    approve: { from: ['REQUESTED'], to: 'CONFIRMED' },
    reject: { from: ['REQUESTED'], to: 'REJECTED' },
    attended: { from: ['CONFIRMED'], to: 'ATTENDED' }
  }[action];
  if (!allowed || !allowed.from.includes(currentStatus)) return null;
  return allowed.to;
}

export function activeSeatCount(statuses) {
  return statuses.filter(status => status === 'REQUESTED' || status === 'CONFIRMED').length;
}

