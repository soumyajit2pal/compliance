"""Shared access rules and persisted states for regulatory import previews."""

from . import models as m

PENDING = 'CONTENT_VALIDATION_PENDING'
READY = 'MIGRATION_READY'
# Existing previews in either state can be saved after current validation.
SAVE_READY_STATUSES = (READY, PENDING)
REPLACEMENT_PENDING = 'REPLACEMENT_PENDING'
DISCARDED = 'DISCARDED'
REVIEW_EVENT = 'IMPORT_CONTENT_REVIEW_REQUIRED'
READY_EVENT = 'IMPORT_READY_TO_LOAD'
RETIRED_EVENTS = {REVIEW_EVENT, READY_EVENT}


def has_global_role(actor, role):
    return not actor.delegation and actor.covers(None, {role})


def regulatory_batch():
    status = m.migration_batch.c.record_status
    return ~status.startswith('OBL_', autoescape=True) & ~status.startswith('HIST_', autoescape=True)
