import journal from './meta/_journal.json';
import m0000 from './0000_mailbox.sql';
import m0001 from './0001_search.sql';
import m0002 from './0002_message_ai.sql';
import m0003 from './0003_spam_examples.sql';

  export default {
    journal,
    migrations: {
      m0000,
m0001,
m0002,
m0003
    }
  }
  