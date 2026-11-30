import type { QuestionAnswer } from '../shared/questions';
import { useLanguage } from './i18n';
import './question-answers.css';

export default function QuestionAnswers({ pairs, unconfirmed }: { pairs: QuestionAnswer[]; unconfirmed?: boolean }) {
  const { t } = useLanguage();
  return <><dl className="question-answers">{pairs.map(({ question, answer }, index) =>
    <div key={index}><dt>{question}</dt><dd>{answer}</dd></div>
  )}</dl>{unconfirmed && <small role="status">{t('回答已保存，Codex 是否收到尚未确认。')}</small>}</>;
}
