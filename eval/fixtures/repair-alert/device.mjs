export function onPush(message, device) {
  device.notify({
    text: message.line,
    sound: message.channel === 'urgent',
    showOnLockScreen: true,
  });
}
