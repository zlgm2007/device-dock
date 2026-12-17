'use strict';

const { DemoDevice, DEMO_SERIAL } = require('./demo-device');
const { renderDemo } = require('./demo-render');

class DemoProvider {
  constructor() {
    this.name = 'demo';
    this.lastError = null;
    this.supportsStream = false;
    this.device = new DemoDevice();
  }

  createStreamSpec() {
    return null;
  }

  async init() {
    return true;
  }

  async list() {
    return [{ serial: DEMO_SERIAL, state: 'device', model: this.device.props.model }];
  }

  async props(serial) {
    if (serial !== DEMO_SERIAL) throw new Error('未知演示设备');
    return { ...this.device.props, battery: { ...this.device.props.battery } };
  }

  async screenshot(serial) {
    if (serial !== DEMO_SERIAL) throw new Error('未知演示设备');
    const started = Date.now();
    const svg = renderDemo(this.device);
    return {
      buffer: Buffer.from(svg, 'utf8'),
      mime: 'image/svg+xml; charset=utf-8',
      width: this.device.props.width,
      height: this.device.props.height,
      adbMs: Date.now() - started,
    };
  }

  async action(serial, action) {
    if (serial !== DEMO_SERIAL) throw new Error('未知演示设备');
    const started = Date.now();
    const detail = await this.device.action(action);
    return { detail, durationMs: Date.now() - started };
  }
}

module.exports = { DemoProvider };
