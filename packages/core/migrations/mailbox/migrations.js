import journal from './meta/_journal.json';
import m0000 from './0000_mailbox.sql';
import m0001 from './0001_search.sql';
import m0002 from './0002_message_ai.sql';
import m0003 from './0003_spam_examples.sql';
import m0004 from './0004_ai_answers.sql';
import m0005 from './0005_contacts.sql';
import m0006 from './0006_search_index_deletes.sql';
import m0007 from './0007_assistant.sql';
import m0008 from './0008_message_lookups.sql';
import m0009 from './0009_filter_rules.sql';

  export default {
    journal,
    migrations: {
      m0000,
m0001,
m0002,
m0003,
m0004,
m0005,
m0006,
m0007,
m0008,
m0009
    }
  }
  