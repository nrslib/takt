export function renderServiceGuide(services, selectedId) {
  return `
    <section class="service-guide" aria-labelledby="service-guide-heading">
      <h2 id="service-guide-heading">予約可能なサービス</h2>
      <p>予約可能なサービスを一覧しています。</p>
      <ul>${services.map(service => `
        <li class="service-option${service.id === selectedId ? ' selected' : ''}">
          <span><strong>${service.name}</strong><small>${service.durationMinutes}分 / ¥${service.unitPrice.toLocaleString('ja-JP')}</small></span>
          <span class="availability-badge">予約可能</span>
        </li>`).join('')}
      </ul>
    </section>`;
}
