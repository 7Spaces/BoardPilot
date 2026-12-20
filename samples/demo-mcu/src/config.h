#ifndef BOARDPILOT_DEMO_CONFIG_H
#define BOARDPILOT_DEMO_CONFIG_H

/* Deliberate demo bug: BME280 max I2C fast-mode clock is 400000 Hz.
 * Change this to 400000 (or 100000), then run Build + Flash + Verify!
 */
#define I2C_CLOCK_HZ 1000000
#define BME280_I2C_ADDR 0x76
#define FIRMWARE_VERSION "1.0.0"

#endif
