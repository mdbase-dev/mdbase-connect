## Fixed

- A cloud copy that falls behind the log after a large write burst catches up faster, so a newly signed-in browser or app waits less for the collection key. The hosted copy now applies back-to-back catch-up slices within one alarm (up to 10 s of work) instead of one 64-item slice per alarm, and a control-plane wake, such as a new device's enrolment, always gets a fresh apply budget.
