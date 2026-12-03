## Fixed

- Runtime: after installing a snapshot, a device no longer re-applies its own enrolment from the rest of the log as a void item, and no longer shows a "voided items" incident (`device-enrol`). Applying an entry no longer moves the policy's position back before control items the install had already applied (connect#2519).
