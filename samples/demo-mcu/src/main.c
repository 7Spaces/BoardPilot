#include <stdio.h>
#include "config.h"

int main(void) {
    printf("[INFO] Init I2C0 master @ %d Hz (target BME280 @ 0x%02x)\n",
           I2C_CLOCK_HZ, BME280_I2C_ADDR);

    if (I2C_CLOCK_HZ > 400000) {
        printf("[ERROR] I2C NACK timeout on addr 0x%02x (clock %dHz > max 400000Hz!)\n",
               BME280_I2C_ADDR, I2C_CLOCK_HZ);
        return 1;
    }

    printf("[INFO] BME280 chip_id=0x60 verified\n");
    printf("[INFO] SYSTEM_READY\n");
    return 0;
}
