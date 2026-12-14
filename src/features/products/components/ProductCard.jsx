import { useState } from 'react';

import { Modal } from '@/ui';

import data from './data';

export default function ProductCard({ groupId, groupName, onCheckout }) {
    const [isDetailsOpen, setIsDetailsOpen] = useState(false);
    const description = data[groupId].description;
    const paragraphs = description.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);

    const openDetails = () => setIsDetailsOpen(true);
    const closeDetails = () => setIsDetailsOpen(false);

    return (
        <>
        <div key={groupId} className="product-card card card--sm flex-column" >
            <div className="card__media">
                <img className="image" src={data[groupId].image} alt="" />
            </div>

            <div className="card__header">
                <h2 className="card__title">{groupName}</h2>

                <div className="card__description" onClick={openDetails}>{description}</div>

                <button type="button" className="card__more" onClick={openDetails}>Подробнее</button>
            </div>

            <div className="card__body">
                <button className="pay-btn btn btn--outlined" onClick={() => onCheckout(groupId)}>Выбрать и оплатить</button>
            </div>
        </div>

            <Modal
                title={groupName}
                open={isDetailsOpen}
                onClose={closeDetails}
            >
                <div className="product-details">
                    <div className="product-details__text">
                        {paragraphs.map((p, i) => <p key={i}>{p}</p>)}
                    </div>

                    <button
                        className="pay-btn btn btn--outlined"
                        onClick={() => { closeDetails(); onCheckout(groupId); }}
                    >Выбрать и оплатить</button>
                </div>
            </Modal>
        </>
    );
}
