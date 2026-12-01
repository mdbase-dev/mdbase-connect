-- Earlier grants have no record of displayed actions. Native grants already require a sync mode.
ALTER TABLE grants ADD COLUMN reviewed_file_actions text[];
ALTER TABLE grants ADD CONSTRAINT reviewed_private_file_actions CHECK (
  reviewed_file_actions IS NULL OR (next_collection_id IS NOT NULL AND next_collection_sync = 'private')
) NOT VALID;
