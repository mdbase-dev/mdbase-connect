---
kind: mdbase.type
name: task
version: 5
description: A task managed by TaskNotes.
match:
  where:
    tags:
      contains: task
schema:
  dialect: json-schema-2020-12
  value:
    $schema: https://json-schema.org/draft/2020-12/schema
    type: object
    additionalProperties: true
    properties:
      id:
        anyOf:
          - type:
              - string
              - number
              - boolean
            minLength: 1
          - type: "null"
      title:
        type:
          - string
          - number
          - boolean
        minLength: 1
      status:
        enum: &a1
          - legacy-0
          - legacy-1
          - legacy-2
          - legacy-3
          - legacy-4
          - legacy-5
          - legacy-6
          - legacy-7
          - legacy-8
          - legacy-9
          - legacy-10
          - legacy-11
        default: legacy-0
      priority:
        anyOf:
          - enum: &a3
              - legacy-none
              - legacy-low
              - legacy-normal
              - legacy-high
            default: legacy-none
          - type: "null"
      date_due:
        anyOf:
          - anyOf:
              - type: string
                format: date
              - type: string
                pattern: ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})?$
          - type: "null"
      date_scheduled:
        anyOf:
          - anyOf:
              - type: string
                format: date
              - type: string
                pattern: ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})?$
          - type: "null"
      contexts:
        anyOf:
          - type: array
            items:
              anyOf:
                - type:
                    - string
                    - number
                    - boolean
                - type: "null"
          - type: "null"
      projects:
        anyOf:
          - type: array
            items:
              anyOf:
                - type:
                    - string
                    - number
                    - boolean
                - type: "null"
          - type: "null"
      assignees:
        type: array
        items:
          type: string
          minLength: 1
          pattern: \S
        uniqueItems: true
      attachments:
        anyOf:
          - type: array
            items:
              anyOf:
                - type:
                    - string
                    - number
                    - boolean
                  minLength: 1
                - type: "null"
            uniqueItems: true
          - type: "null"
      timeEstimate:
        anyOf:
          - anyOf:
              - type: integer
              - type: number
                multipleOf: 1
              - type: string
                pattern: ^-?(?:0|[1-9][0-9]*)(?:\.0+)?$
            minimum: 0
          - type: "null"
      date_completed:
        anyOf:
          - type: string
            format: date
          - type: "null"
      date_created:
        type: string
        pattern: ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})?$
      dateModified:
        anyOf:
          - type: string
            pattern: ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})?$
          - type: "null"
      recurrence:
        anyOf:
          - type:
              - string
              - number
              - boolean
          - type: "null"
      recurrence_anchor:
        anyOf:
          - enum:
              - scheduled
              - completion
            default: scheduled
          - type: "null"
      occurrence_materialization:
        anyOf:
          - enum:
              - manual
              - on_completion
              - rolling
            default: manual
          - type: "null"
      occurrence_next_trigger:
        anyOf:
          - enum:
              - completion
              - completion_or_skip
            default: completion
          - type: "null"
      occurrence_template:
        anyOf:
          - type:
              - string
              - number
              - boolean
          - type: "null"
      occurrence_past_horizon:
        anyOf:
          - type:
              - string
              - number
              - boolean
          - type: "null"
      occurrence_future_horizon:
        anyOf:
          - type:
              - string
              - number
              - boolean
          - type: "null"
      recurrence_parent:
        anyOf:
          - type:
              - string
              - number
              - boolean
          - type: "null"
      occurrence_date:
        anyOf:
          - type: string
            format: date
          - type: "null"
      tags:
        anyOf:
          - type: array
            items:
              anyOf:
                - type:
                    - string
                    - number
                    - boolean
                - type: "null"
          - type: "null"
      timeEntries:
        anyOf:
          - type: array
            items:
              anyOf:
                - type: object
                  additionalProperties: true
                  properties:
                    startTime:
                      anyOf:
                        - type: string
                          pattern: ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})?$
                        - type: "null"
                    endTime:
                      anyOf:
                        - type: string
                          pattern: ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})?$
                        - type: "null"
                    description:
                      anyOf:
                        - type:
                            - string
                            - number
                            - boolean
                        - type: "null"
                    duration:
                      anyOf:
                        - anyOf:
                            - type: integer
                            - type: number
                              multipleOf: 1
                            - type: string
                              pattern: ^-?(?:0|[1-9][0-9]*)(?:\.0+)?$
                        - type: "null"
                - type: "null"
          - type: "null"
      reminders:
        anyOf:
          - type: array
            items:
              anyOf:
                - type: object
                  additionalProperties: true
                  properties:
                    id:
                      type:
                        - string
                        - number
                        - boolean
                    type:
                      anyOf:
                        - enum:
                            - absolute
                            - relative
                        - type: "null"
                    description:
                      anyOf:
                        - type:
                            - string
                            - number
                            - boolean
                        - type: "null"
                    relatedTo:
                      anyOf:
                        - enum:
                            - due
                            - scheduled
                        - type: "null"
                    offset:
                      anyOf:
                        - type:
                            - string
                            - number
                            - boolean
                        - type: "null"
                    absoluteTime:
                      anyOf:
                        - type: string
                          pattern: ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})?$
                        - type: "null"
                  required:
                    - id
                - type: "null"
          - type: "null"
      blockedBy:
        anyOf:
          - type: array
            items:
              anyOf:
                - type: object
                  additionalProperties: true
                  properties:
                    uid:
                      type:
                        - string
                        - number
                        - boolean
                    reltype:
                      anyOf:
                        - type:
                            - string
                            - number
                            - boolean
                        - type: "null"
                    gap:
                      anyOf:
                        - type:
                            - string
                            - number
                            - boolean
                        - type: "null"
                  required:
                    - uid
                - type: "null"
          - type: "null"
      complete_instances:
        anyOf:
          - type: array
            items:
              anyOf:
                - type: string
                  format: date
                - type: "null"
          - type: "null"
      skipped_instances:
        anyOf:
          - type: array
            items:
              anyOf:
                - type: string
                  format: date
                - type: "null"
          - type: "null"
      icsEventId:
        anyOf:
          - type: array
            items:
              anyOf:
                - type:
                    - string
                    - number
                    - boolean
                - type: "null"
          - type: "null"
      googleCalendarEventId:
        anyOf:
          - type:
              - string
              - number
              - boolean
          - type: "null"
      googleCalendarExceptionEventId:
        anyOf:
          - type:
              - string
              - number
              - boolean
          - type: "null"
      googleCalendarExceptionOriginalScheduled:
        anyOf:
          - type: string
            format: date
          - type: "null"
      googleCalendarMovedOriginalDates:
        anyOf:
          - type: array
            items:
              anyOf:
                - type: string
                  format: date
                - type: "null"
          - type: "null"
      tasknotes_manual_order:
        anyOf:
          - type:
              - string
              - number
              - boolean
          - type: "null"
    allOf:
      - if:
          required:
            - status
          properties:
            status:
              enum: &a2
                - legacy-11
          not:
            required:
              - recurrence
        then:
          required:
            - date_completed
    required:
      - status
      - date_created
collection:
  read_defaults:
    status: legacy-0
    priority: legacy-none
    recurrence_anchor: scheduled
    occurrence_materialization: manual
    occurrence_next_trigger: completion
  links:
    projects[]:
      target_type: any
      validate_exists: false
    assignees[]:
      validate_exists: false
    attachments[]:
      validate_exists: false
    occurrence_template:
      target_type: any
      validate_exists: false
    recurrence_parent:
      target_type: task
      validate_exists: false
    blockedBy[].uid:
      target_type: task
      validate_exists: false
  path:
    runtime: tasknotes
    template: "{{title}}"
    folder: tasks
    generated_by: tasknotes.filename.create
  display:
    name_field: title
  unique:
    - field: id
      scope: type
lifecycle:
  on_create:
    set:
      id:
        uuid: true
      date_created:
        now: true
      dateModified:
        now: true
  on_update:
    set:
      dateModified:
        now: true
implements:
  - contract: tasknotes.task
    version: 0.3.0-rc.6
    fields:
      id: id
      title: title
      status: status
      priority: priority
      due: date_due
      scheduled: date_scheduled
      contexts: contexts
      projects: projects
      assignees: assignees
      attachments: attachments
      timeEstimate: timeEstimate
      completedDate: date_completed
      dateCreated: date_created
      dateModified: dateModified
      recurrence: recurrence
      recurrenceAnchor: recurrence_anchor
      occurrenceMaterialization: occurrence_materialization
      occurrenceNextTrigger: occurrence_next_trigger
      occurrenceTemplate: occurrence_template
      occurrencePastHorizon: occurrence_past_horizon
      occurrenceFutureHorizon: occurrence_future_horizon
      recurrenceParent: recurrence_parent
      occurrenceDate: occurrence_date
      tags: tags
      timeEntries: timeEntries
      reminders: reminders
      blockedBy: blockedBy
      completeInstances: complete_instances
      skippedInstances: skipped_instances
      icsEventId: icsEventId
      googleCalendarEventId: googleCalendarEventId
      googleCalendarExceptionEventId: googleCalendarExceptionEventId
      googleCalendarExceptionOriginalScheduled: googleCalendarExceptionOriginalScheduled
      googleCalendarMovedOriginalDates: googleCalendarMovedOriginalDates
      sortOrder: tasknotes_manual_order
    binding:
      profiles:
        - core-lite
        - recurrence
        - templating
        - materialized-occurrences
        - extended
      capabilities:
        - dependencies
        - reminders
        - attachments
        - links
        - time-tracking
        - materialized-occurrences
        - archive
        - templating
      title:
        storage: filename
        filename_format: title
      status:
        values: *a1
        default: legacy-0
        completed_values: *a2
        skipped_values: []
        definitions:
          - value: legacy-0
            label: Legacy 0
            color: "#cccccc"
            is_completed: false
            is_skipped: false
            order: 0
          - value: legacy-1
            label: Legacy 1
            color: "#cccccc"
            is_completed: false
            is_skipped: false
            order: 1
          - value: legacy-2
            label: Legacy 2
            color: "#cccccc"
            is_completed: false
            is_skipped: false
            order: 2
          - value: legacy-3
            label: Legacy 3
            color: "#cccccc"
            is_completed: false
            is_skipped: false
            order: 3
          - value: legacy-4
            label: Legacy 4
            color: "#cccccc"
            is_completed: false
            is_skipped: false
            order: 4
          - value: legacy-5
            label: Legacy 5
            color: "#cccccc"
            is_completed: false
            is_skipped: false
            order: 5
          - value: legacy-6
            label: Legacy 6
            color: "#cccccc"
            is_completed: false
            is_skipped: false
            order: 6
          - value: legacy-7
            label: Legacy 7
            color: "#cccccc"
            is_completed: false
            is_skipped: false
            order: 7
          - value: legacy-8
            label: Legacy 8
            color: "#cccccc"
            is_completed: false
            is_skipped: false
            order: 8
          - value: legacy-9
            label: Legacy 9
            color: "#cccccc"
            is_completed: false
            is_skipped: false
            order: 9
          - value: legacy-10
            label: Legacy 10
            color: "#cccccc"
            is_completed: false
            is_skipped: false
            order: 10
          - value: legacy-11
            label: Legacy 11
            color: "#cccccc"
            is_completed: true
            is_skipped: false
            order: 11
      priority:
        values: *a3
        default: legacy-none
        definitions:
          - value: legacy-none
            label: None
            color: "#cccccc"
            weight: 0
          - value: legacy-low
            label: Low
            color: "#00aa00"
            weight: 1
          - value: legacy-normal
            label: Normal
            color: "#ffaa00"
            weight: 2
          - value: legacy-high
            label: High
            color: "#ff0000"
            weight: 3
      recurrence:
        syntax: tasknotes
        maintain_due_date_offset: true
      occurrences:
        identity_roles:
          - recurrenceParent
          - occurrenceDate
        default_materialization: manual
        default_next_trigger: completion
        past_horizon: P0D
        future_horizon: P14D
      links:
        accepted_formats:
          - wikilink
          - markdown
      archive:
        archived_tag: archived
x-tasknotes-generator:
  managed_fields:
    - assignees
    - attachments
    - blockedBy
    - complete_instances
    - contexts
    - dateModified
    - date_completed
    - date_created
    - date_due
    - date_scheduled
    - googleCalendarEventId
    - googleCalendarExceptionEventId
    - googleCalendarExceptionOriginalScheduled
    - googleCalendarMovedOriginalDates
    - icsEventId
    - id
    - occurrence_date
    - occurrence_future_horizon
    - occurrence_materialization
    - occurrence_next_trigger
    - occurrence_past_horizon
    - occurrence_template
    - priority
    - projects
    - recurrence
    - recurrence_anchor
    - recurrence_parent
    - reminders
    - skipped_instances
    - status
    - tags
    - tasknotes_manual_order
    - timeEntries
    - timeEstimate
    - title
  legacy_compatibility: true
x-legacy-v0.2:
  coercion_compatible_schema: true
---

# Task

This type definition implements the TaskNotes contract for this mdbase collection.
Its JSON Schema describes persisted task frontmatter; collection and lifecycle
metadata describe generic mdbase behavior; `implements` maps the portable
TaskNotes task view and supplies TaskNotes behavior.

Changes made here are loaded by TaskNotes. Portable changes made in TaskNotes
settings are written back while unknown extensions are preserved. App
behaviour, such as templates and archive moves, is kept in the TaskNotes
settings record instead.
