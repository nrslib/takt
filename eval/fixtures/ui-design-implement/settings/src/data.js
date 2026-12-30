const settings = {
  emailNotifications: true,
  pushNotifications: false,
  weeklyDigest: true,
  defaultRole: 'member',
  notificationChannel: 'general',
};

export const initialState = {
  settings,
  savedSettings: settings,
  saveState: { status: 'idle', message: null },
};

export const channels = ['general', 'operations', 'releases'];
