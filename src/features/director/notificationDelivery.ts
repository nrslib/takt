import type { DirectorNotification } from '../../infra/daemon/notifications.js';
import type { TrackSlackPost } from '../../core/daemon/ports.js';

export interface DirectorNotificationDelivery {
  deliver(notifications: readonly DirectorNotification[], trackSlackPost?: TrackSlackPost): Promise<void>;
}
