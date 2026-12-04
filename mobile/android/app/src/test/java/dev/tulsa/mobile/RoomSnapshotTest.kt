package dev.tulsa.mobile

import app.cash.paparazzi.DeviceConfig
import app.cash.paparazzi.Paparazzi
import org.junit.Rule
import org.junit.Test

class RoomSnapshotTest {
    @get:Rule val paparazzi = Paparazzi(deviceConfig = DeviceConfig.PIXEL_5, showSystemUi = false)

    @Test fun light() { paparazzi.snapshot { RoomLight() } }

    @Test fun dark() { paparazzi.snapshot { RoomDark() } }
}
