// 本地演练时钟：席位有效期、复核窗口、交接时刻全部以它为准。
// OIDC 登录证明里的 auth_time 来自身份方实际时钟，仍按真实时间校验新鲜度。
export class LabClock {
  constructor(start = '2030-04-18T12:00:00Z') {
    this.offsetMs = Date.parse(start) - Date.now();
  }

  now() {
    return new Date(Date.now() + this.offsetMs);
  }

  nowISO() {
    return this.now().toISOString();
  }

  set(iso) {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) throw new Error('无法识别的时刻');
    this.offsetMs = ms - Date.now();
    return this.nowISO();
  }

  advance(ms) {
    this.offsetMs += Number(ms);
    return this.nowISO();
  }
}
